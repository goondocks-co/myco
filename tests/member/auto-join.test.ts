import { publishFixtureDocuments } from '../myco-server/helpers/fixtures.js';
import worker from '@myco-server-worker/index.js';
import { asOwner, asOwnerPost, OWNER_ENV } from '../myco-server/helpers/owner.js';
import { pathToFileURL } from 'node:url';
/**
 * Auto-join (#1547): a git repository this machine meets with no connection of its own joins the machine's default
 * Deployment by itself, through the real hooks, the member helper's join bucket and `myco member auto-join` against the
 * in-process Deployment.
 *
 * Repositories are made under `target/`, inside the checkout: every temporary folder is one the machine never
 * captures, so a repository there would say nothing.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  repositorySentTo,
  writeAutoJoinState, AUTO_JOIN_RETRY_MS, autoJoinDir, isLeft, JOIN_BUCKET, listJoinRequests, listPendingImports, queueImport, requestJoin, takeRepositoryLock, machineSalt, markLeft, markSweepDone, placeRepository, askedAbout, enclosingFolders, notCapturedNotice, readAutoJoinState, rootKeyFor, silentRepository, sweepDone,
} from '@myco/member/auto-join.js';
import type { DetachedSpawn } from '@myco/runtime/spawn-detached.js';
import { readDefaultDeployment, recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { cacheDeploymentFeatures } from '@myco/member/context-cache.js';
import { cacheMachineSettings, machineAutoJoinLeaves } from '@myco/member/machine-settings.js';
import { readMissingMembership, recordMissingMembership } from '@myco/member/no-membership.js';
import { kickWaitingProjects } from '@myco/member/sweep.js';
import { appendPending, expirePending, flushPending, listPending, PENDING_MAX_RECORDS, PENDING_TTL_MS, PENDING_UNASKED_TTL_MS, pendingDir, pendingSpool, recordJoinEvidence } from '@myco/member/pending.js';
import { machineSettingsPath, readRegistryEntry, registryEntryPath, readDeploymentMembership, REGISTRY_VERSION, writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { MemberSpool } from '@myco/member/spool.js';
import { readCaptureLoss } from '@myco/member/capture-loss.js';
import { unboundedBudget } from '@myco/member/budget.js';
import { ServerClient } from './helpers/env-client.js';
import { mintId, promptEvent, sessionStartEvent } from '@myco/member/envelope.js';
import { observeSetupStatus } from '@myco/setup/observe.js';
import { renderSetupStatus } from '@myco/cli/setup-status.js';
import { captureHealthChecks, waitingMemberChecks } from '@myco/cli/doctor-capture.js';
import { joinPass, keepOut, runAutoJoin, settleConnection } from '@myco/cli/member-auto-join.js';
import { logoutDeployment } from '@myco/member/logout.js';
import { helperPass } from '@myco/cli/member-helper.js';
import { helperLogPath, kickHelper, runHelper, type HelperPass, type HelperPassResult } from '@myco/member/helper.js';
import { runHelperVerb } from '@myco/cli/member-helper.js';
import { defaultDeploymentPath } from '@myco/member/default-deployment.js';
import { GIT_AT_TURN_END_FEATURE, RESOLVE_PROJECT_PATH, UNCAPTURED_STATE_PATH, REPOSITORY_HELD } from '@goondocks/myco-shared/member-protocol';
import { MAX_PROJECTS } from '@myco-server-worker/constants.js';
import { enterProjects } from '../myco-server/helpers/projects.js';
import { rootSlug } from '@myco/symbionts/transcript-attribution.js';
import { autoJoinHold } from '@myco/member/auto-join-hook.js';
import {  } from '@myco-server-worker/ingest/parse.js';
import { run as runMemberCli } from '@myco/cli/member.js';
import { memberRig, tempMycoHome, TEST_MACHINE_ID, type MemberRig } from './helpers/server.js';
import { recordingFetch, runHelperHere, runHookWithHookRows as runHook } from './helpers/hooks.js';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';
import { recordProvision } from '@myco/symbionts/member-provision-record.js';
import * as memberRepair from '@myco/cli/member-repair.js';
import { installLostGit } from './helpers/lost-git.js';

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

  it('names at most three folders around a repository, nearest first, below the home and every captured folder, each by one key however it is reached', () => {
    const named = (root: string, captured: string[] = []) => enclosingFolders(root, captured, mycoHome, { home: base }).map(({ name }) => name);
    const deep = repository(path.join(base, 'a', 'b', 'c', 'd'), 'deep', null);
    expect([named(deep), named(repository(path.join(base, 'a'), 'near', null)), named(repository(base, 'top', null))]).toEqual([['d', 'c', 'b'], ['a'], []]);
    expect([named(deep, [path.join(base, 'a', 'b')]), named(deep, ['~/a/b/c/d'])]).toEqual([['d', 'c'], []]);
    // A captured folder that cannot be read still bounds them by its spelling; around a repository that cannot be, none is named.
    const loop = path.join(base, 'a', 'b', 'loop');
    fs.symlinkSync(loop, loop);
    expect([named(deep, [loop]), named(path.join(loop, 'x', 'y'))]).toEqual([['d', 'c'], []]);
    fs.symlinkSync(path.join(base, 'a', 'b'), path.join(base, 'linked'));
    expect(enclosingFolders(path.join(base, 'linked', 'c', 'd', 'deep'), [], mycoHome, { home: base })).toEqual(enclosingFolders(deep, [], mycoHome, { home: base }));
    expect(enclosingFolders(deep, [], mycoHome, { home: base })[0]!.key).toBe(rootKeyFor(path.dirname(deep), mycoHome));
  });

  it('reads only the capture folders the one capture folder rule accepts, whatever the cache holds', () => {
    cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': ['C:\\', '/', 'Repos', '~\\Repos', '/srv/repos'] } }, mycoHome);
    expect(machineAutoJoinLeaves(SERVER_URL, mycoHome).autoJoinRoots).toEqual(['~\\Repos', '/srv/repos']);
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

  it('starts the join bucket\'s helper on the next hook when one could not be started', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    await runHook('user-prompt-submit', { session_id: 'sess-f', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: () => ({ started: false }) });
    await runHook('user-prompt-submit', { session_id: 'sess-f', hook_event_name: 'UserPromptSubmit', prompt: 'again', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(spawned).toHaveLength(1);
    expect(requested()).toEqual([root]);
  });

  it('keys no plan to a project while the repository is still joining', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const plan = path.join(root, '.claude', 'plans', 'p.md');
    fs.mkdirSync(path.dirname(plan), { recursive: true });
    fs.writeFileSync(plan, '# A plan\n\nstep one\n');
    await runHook('post-tool-use', { session_id: 'sess-p', hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: plan, content: '# A plan' }, cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    const pending = new MemberSpool(null, { mycoHome, dir: pendingDir(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL), initialize: false });
    expect(pending.sessionIds().flatMap((id) => pending.readRecords(id)).map((r) => (r !== null && "kind" in r ? r.kind : null))).toEqual([]);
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

  it('waits to be tried again, and reports nothing, while the folders this machine captures have never been read', async () => {
    fs.rmSync(machineSettingsPath(SERVER_URL, mycoHome), { force: true });
    const root = repository(path.join(base, 'Repos'), 'unread', 'https://github.com/acme/unread.git');
    const unread = (async (input: RequestInfo | URL, init?: RequestInit) => new URL(new Request(input, init).url).pathname === '/members/settings'
      ? new Response('', { status: 503 }) : rig.fetch(input as never, init)) as typeof fetch;
    expect((await runAutoJoin(['--root', root], { mycoHome, fetch: unread, spawn, stdout: () => {}, stderr: () => {} }))[0]).toMatchObject({ result: 'unreachable' });
    expect(uncaptured()).toEqual([]);
  });

  it('captures the first session in a folder added on the dashboard before this machine has cached it', async () => {
    const root = repository(path.join(base, 'elsewhere'), 'gadget', 'https://github.com/acme/gadget.git');
    rig.env.sqlite.run(`INSERT OR REPLACE INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.auto_join_roots', ?, 1, ?)`,
      [TEST_MACHINE_ID, JSON.stringify([path.join(base, 'Repos'), path.join(base, 'elsewhere')]), `mem_${TEST_MACHINE_ID}`]);
    const started = await runHook('session-start', { session_id: 'sess-g', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-g'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(started.stdout).not.toContain('not capturing');
    const prompted = await runHook('user-prompt-submit', { session_id: 'sess-g', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(prompted.stderr).not.toContain('error');
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined', moved: 1 });
    expect(rig.env.sqlite.query(`SELECT kind FROM events WHERE session_id = 'sess-g'`).all()).toEqual([{ kind: 'session.start' }, { kind: 'transcript.segment' }]);
  });

  it('runs a prompt hook first in a repository with no connection without an error', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const hook = await runHook('user-prompt-submit', { session_id: 'sess-u', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, 'sess-u') }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(hook.stderr).not.toContain('error');
  });

  it('writes nothing to stderr and counts no missed membership while a repository holds its capture', async () => {
    const root = repository(path.join(base, 'elsewhere'), 'gadget', 'https://github.com/acme/gadget.git');
    const prompt = (session: string) => runHook('user-prompt-submit', { session_id: session, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, session) }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    const first = await prompt('sess-h1');
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'outside_folders' });
    const told = await prompt('sess-h2');
    expect(told.stdout).toContain('outside the folders this machine captures');
    expect({ stderr: [first.stderr, told.stderr], missed: readMissingMembership(root, mycoHome), held: listPending({ mycoHome, now: Date.now() }).length })
      .toEqual({ stderr: ['', ''], missed: null, held: 1 });
    // Where auto-join has no say, the miss is still said and counted.
    const scratch = repository(fs.mkdtempSync(path.join(temporary, 'scratch-')), 'scratch', 'https://github.com/acme/scratch.git');
    const silent = await runHook('user-prompt-submit', { session_id: 'sess-h3', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: scratch }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect({ said: silent.stderr.includes('no registry entry'), counted: readMissingMembership(scratch, mycoHome)?.count }).toEqual({ said: true, counted: 1 });
  });

  it('tries a refused repository again at once when this machine learns it was connected from "Needs you"', async () => {
    const root = repository(path.join(base, 'Repos'), 'notes', null);
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'missed', reason: 'no_remote' });
    const prompt = (n: number) => runHook('user-prompt-submit', { session_id: `sess-c${n}`, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, `sess-c${n}`) }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    await prompt(1);
    expect({ spawned, requested: requested() }).toEqual({ spawned: [], requested: [] });
    cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': [path.join(base, 'Repos')], 'capture.connect_roots': { [rootKeyFor(root, mycoHome)]: '' } } }, mycoHome);
    await prompt(2);
    expect({ kicks: spawned.map((s) => s.args.slice(-5)), requested: requested() }).toEqual({ kicks: [joinKick()], requested: [root] });
  });

  it('tries a repository found outside the folders again at once when this machine\'s folders come to hold it', async () => {
    const root = repository(path.join(base, 'elsewhere'), 'gadget', 'https://github.com/acme/gadget.git');
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'outside_folders' });
    const prompt = (n: number) => runHook('user-prompt-submit', { session_id: `sess-m${n}`, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, `sess-m${n}`) }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    await prompt(1);
    expect({ spawned, requested: requested() }).toEqual({ spawned: [], requested: [] });
    captureFolders([path.join(base, 'Repos'), path.join(base, 'elsewhere')]);
    await prompt(2);
    expect({ kicks: spawned.map((s) => s.args.slice(-5)), requested: requested() }).toEqual({ kicks: [joinKick()], requested: [root] });
  });
});

describe('the member helper\'s join bucket', () => {
  for (const interruption of ['none', 'repair-busy', 'binding-before-state'] as const) it(`publishes provisioned Claude tools and reconnect notice after ${interruption}`, async () => {
    const previousHome = process.env.HOME;
    const home = path.join(mycoHome, 'agent-home');
    fs.mkdirSync(home);
    process.env.HOME = home;
    try {
      const existing = repository(path.join(base, 'Repos'), 'existing', null);
      const personal = repository(path.join(base, 'personal'), 'private', null);
      for (const [root, serverUrl, token] of [[existing, SERVER_URL, rig.token], [personal, 'https://personal.invalid', 'B'.repeat(43)]]) {
        writeRegistryEntry({ version: REGISTRY_VERSION, root, projectId: 'proj_existing', serverUrl, token, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
      }
      const manifest = loadManifests().find(manifest => manifest.name === 'claude-code')!;
      const installer = new SymbiontInstaller(manifest, existing, resolvePackageRoot(), false, mycoHome);
      installer.installMemberMcp();
      recordProvision(mycoHome, { version: 'test', serverUrl: SERVER_URL, agents: ['claude-code'] });
      const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
      const config = (): any => JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
      expect(config().projects[root]).toBeUndefined();
      expect(config().mcpServers?.myco).toBeUndefined();
      const started = await runHook('session-start', { session_id: 'sess-tools', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-tools'), cwd: root }, { fetch: rig.fetch, helperSpawn: spawn });
      expect(started.stdout).not.toContain('Reconnect Myco tools');
      const prompt = (sessionId: string) => runHook('user-prompt-submit', { session_id: sessionId, prompt: 'Continue', cwd: root }, { fetch: rig.fetch, helperSpawn: spawn });
      if (interruption === 'binding-before-state') {
        writeRegistryEntry({ version: REGISTRY_VERSION, root, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
        expect(readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)).toBeNull();
      }
      if (interruption === 'repair-busy') {
        const busy = spyOn(memberRepair, 'reconcileProjectMcp').mockImplementationOnce(() => { throw new memberRepair.MemberRepairBusyError(); });
        try { await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false }); }
        finally { busy.mockRestore(); }
        expect(readRegistryEntry(root, mycoHome)?.serverUrl).toBe(SERVER_URL);
        expect(config().projects[root]).toBeUndefined();
        expect(requested()).toContain(root);
        expect(rig.env.sqlite.query("SELECT count(*) AS n FROM events WHERE session_id = 'sess-tools' AND kind = 'session.start'").get()).toEqual({ n: 1 });
        expect((await prompt('sess-tools')).stdout).not.toContain('Reconnect Myco tools');
      }
      await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
      expect(readRegistryEntry(root, mycoHome)?.serverUrl).toBe(SERVER_URL);
      expect(config().projects[root].mcpServers.myco.args).toEqual(['mcp', '--credential', 'registry', '--root', root]);
      expect(config().projects[root].hasTrustDialogAccepted).toBeUndefined();
      expect(config().projects[personal].mcpServers.myco).toBeDefined();
      expect(requested()).not.toContain(root);
      expect(readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)?.mcpReady).toEqual(['claude-code']);
      expect((await prompt('sess-tools')).stdout).toContain('Reconnect Myco tools with /mcp');
      expect((await prompt('sess-tools')).stdout).not.toContain('Reconnect Myco tools');
      expect((await prompt('sess-fresh')).stdout).not.toContain('Reconnect Myco tools');
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    }
  });

  it('joins the repository a hook asked about, in the helper, and delivers what was held', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    // The hook asks for the join and kicks the bucket; its helper runs here.
    await runHook('session-start', { session_id: 'sess-h', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-h'), cwd: root }, { helpers: 'run', fetch: rig.fetch });
    const entry = readRegistryEntry(root, mycoHome);
    expect(entry?.projectId).toBeString();
    expect(rig.env.sqlite.query(`SELECT project_id, kind FROM events WHERE session_id = 'sess-h'`).all()).toEqual([{ project_id: entry!.projectId, kind: 'session.start' }, { project_id: entry!.projectId, kind: 'transcript.segment' }]);
    expect(requested()).toEqual([]);
    expect(listPending({ mycoHome, now: Date.now() })).toEqual([]);
  });

  it('sweeps the repositories met before auto-join first, once, on the machine\'s first pass', async () => {
    const met = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    recordMissingMembership(met, { mycoHome });
    fs.rmSync(path.join(mycoHome, 'member', 'auto-join', 'sweep.json'));
    await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
    expect({ joined: readRegistryEntry(met, mycoHome) !== null, swept: sweepDone(mycoHome) }).toEqual({ joined: true, swept: true });
  });

  it('keeps a request whose repository another attempt holds, for the next pass', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    await runHook('user-prompt-submit', { session_id: 'sess-k', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { fetch: rig.fetch, helperSpawn: spawn });
    const held = takeRepositoryLock(rootKeyFor(root, mycoHome), mycoHome)!;
    try {
      await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
      expect(requested()).toEqual([root]);
    } finally {
      held.release();
    }
    await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
    expect({ requested: requested(), joined: readRegistryEntry(root, mycoHome) !== null }).toEqual({ requested: [], joined: true });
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
  }, 60_000);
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

  it('reports a repository outside the folders for "Needs you" at most once a day', async () => {
    const root = repository(path.join(base, 'elsewhere'), 'gadget', 'https://github.com/acme/gadget.git');
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'outside_folders' });
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'outside_folders' });
    expect(uncaptured()).toEqual([{ root_key: rootKeyFor(root, mycoHome), label: 'gadget', reason: 'outside_folders', misses: 1 }]);
    expect(readRegistryEntry(root, mycoHome)).toBeNull();
  });

  it.each(process.platform === 'win32' ? ['gone'] : ['gone', 'cache'])('withdraws a report for a %s folder once and keeps its held capture', async (cause) => {
    const root = repository(path.join(base, cause), 'scratch', null);
    const active = repository(path.join(base, 'Repos'), 'active', 'https://github.com/acme/active.git');
    await join(['--root', active]);
    await runHook('session-start', { session_id: 'sess-gone', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-gone'), cwd: root }, { fetch: rig.fetch });
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'outside_folders' });
    const listed = async () => (await worker.fetch(await asOwner(rig.env.db, '/api/uncaptured'), { ...rig.env.env, ...OWNER_ENV })).json();
    expect(await listed()).toMatchObject({ items: [{ label: 'scratch' }] });
    if (cause === 'cache') process.env.XDG_CACHE_HOME = path.dirname(root);
    else fs.rmSync(root, { recursive: true });
    const { fetch, requests } = recordingFetch(rig.fetch);
    await runHook('session-start', { session_id: 'sess-active', hook_event_name: 'SessionStart', transcript_path: transcript(active, 'sess-active'), cwd: active }, { helpers: 'run', fetch });
    await joinPass(mycoHome, { fetch, spawn })(Date.now() + 60_000, { force: false });
    expect(await listed()).toMatchObject({ items: [] });
    expect(requests.filter(r => r.path.startsWith('/members/uncaptured'))).toHaveLength(1);
    expect(listPending({ mycoHome, now: Date.now() })).toMatchObject([{ root, records: 1 }]);
  });

  it('connects an idle clone and delivers held capture once its origin joins, while honoring a dismissal and a folder never asked about outside every captured one', async () => {
    const source = repository(path.join(base, 'Repos'), 'source repo', 'https://github.com/acme/source.git');
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial', '--allow-empty'], { cwd: source });
    const clone = path.join(base, 'copy');
    execFileSync('git', ['clone', '-q', pathToFileURL(source).href, clone]);
    execFileSync('git', ['checkout', '-qb', 'clone-branch'], { cwd: clone });
    expect((await join(['--root', clone]))[0]).toMatchObject({ result: 'outside_folders' });
    const at = Date.now();
    const route = { root: clone, rootKey: rootKeyFor(clone, mycoHome), serverUrl: SERVER_URL };
    const stage = pendingSpool(route, { login: {}, mycoHome, now: at })!.stagerFor('sess-clone');
    const event = sessionStartEvent({ agent: 'claude-code', sessionId: 'sess-clone', stage, now: () => at },
      { startedAt: at, originPath: clone, branch: 'clone-branch' });
    expect(appendPending(route, 'sess-clone', [event], undefined, { login: {}, mycoHome, now: at })).toBe('pending');
    const dismissed = path.join(base, 'dismissed');
    execFileSync('git', ['clone', '-q', source, dismissed]);
    const apart = path.join(base, 'scratch', 'apart'), captured = path.join(base, 'Repos', 'scratch', 'captured');
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.quiet_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify([apart, captured].map(path.dirname)), `mem_${TEST_MACHINE_ID}`]);
    for (const root of [apart, captured]) {
      execFileSync('git', ['clone', '-q', source, root]);
      await join(['--root', root]);
    }
    await join(['--root', dismissed]);
    const decision = await asOwnerPost(rig.env.db, `/api/uncaptured/${TEST_MACHINE_ID}/${rootKeyFor(dismissed, mycoHome)}/dismiss`, {});
    expect((await worker.fetch(decision, { ...rig.env.env, ...OWNER_ENV })).status).toBe(200);
    const [joined] = await join(['--root', source]);
    expect(listJoinRequests(mycoHome)).toEqual([]);
    const offlineWithdrawal: typeof rig.fetch = async (input, init) => {
      const request = new Request(input, init);
      return new URL(request.url).pathname === UNCAPTURED_STATE_PATH ? Response.json({ message: 'Try again' }, { status: 503 }) : rig.fetch(request);
    };
    await joinPass(mycoHome, { fetch: offlineWithdrawal, spawn })(Date.now() + 60_000, { force: false });
    expect(rig.env.sqlite.query('SELECT project_id, origin_path, branch FROM sessions WHERE session_id = ?').get('sess-clone'))
      .toEqual({ project_id: (joined as { projectId: string }).projectId, origin_path: clone, branch: 'clone-branch' });
    expect([dismissed, apart, captured].map(root => readRegistryEntry(root, mycoHome)?.projectId ?? null)).toEqual([null, null, (joined as { projectId: string }).projectId]);
    expect(uncaptured().map(row => row.label)).toEqual(['copy']);
    await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
    expect(uncaptured()).toEqual([]);
  });

  it('has the Deployment forget a repository under a folder never asked about, says when an older one refuses, and asks again', async () => {
    const root = repository(path.join(base, 'scratch'), 'gadget', 'https://github.com/acme/gadget.git');
    await join(['--root', root]);
    expect(uncaptured().map((r) => r.label)).toEqual(['gadget']);
    await runHook('session-start', { session_id: 'sess-g', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-g'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    const toldOf = () => captureHealthChecks(mycoHome, [], Date.now(), new Set())[0]!.summary?.includes(root);
    expect(toldOf()).toBe(true);
    // The member adds the folder on the dashboard; this machine caches it at a session start anywhere, with no agent in the repository.
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.quiet_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify([path.join(base, 'scratch')]), `mem_${TEST_MACHINE_ID}`]);
    cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': [path.join(base, 'Repos')], 'capture.connect_roots': {}, 'capture.quiet_roots': [path.join(base, 'scratch')] } }, mycoHome);
    expect(toldOf()).toBe(false);
    const older: typeof rig.fetch = async (input, init) => {
      const req = new Request(input, init);
      return (await req.clone().text()).includes('"quiet"') ? Response.json({ persisted: false, code: 'invalid_field', reason: 'state must be connected, left, full or expired' }) : rig.fetch(req);
    };
    await joinPass(mycoHome, { fetch: older, spawn })(Date.now() + 60_000, { force: false });
    expect(uncaptured()).toHaveLength(1);
    expect(readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)).toMatchObject({ asked: false, detail: expect.stringContaining('state must be') });
    expect((await join(['--root', root]))[0]).toEqual({ root, result: 'outside_folders' });
    expect(uncaptured()).toEqual([]);
    expect(readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)).not.toHaveProperty('detail');
  });

  it('sends quiet once for a report already gone, and never for a repository connected since it was reported', async () => {
    const dismissed = repository(path.join(base, 'scratch'), 'dismissed', null);
    const joined = repository(path.join(base, 'scratch'), 'joined-late', null);
    const connected = repository(path.join(base, 'Repos'), 'connected', 'https://github.com/acme/connected.git');
    for (const root of [dismissed, joined, connected]) await join(['--root', root]);
    // The dashboard dismissed one, clearing its report; the other was connected before its state settled.
    rig.env.sqlite.run(`DELETE FROM uncaptured_roots WHERE root_key = ?`, [rootKeyFor(dismissed, mycoHome)]);
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.quiet_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify([path.join(base, 'scratch')]), `mem_${TEST_MACHINE_ID}`]);
    writeRegistryEntry({ ...readRegistryEntry(connected, mycoHome)!, root: joined }, { mycoHome });
    const { fetch, requests } = recordingFetch(rig.fetch);
    expect((await runAutoJoin(['--root', dismissed], { mycoHome, fetch, stdout: () => {}, stderr: () => {} }))[0]).toEqual({ root: dismissed, result: 'outside_folders' });
    await joinPass(mycoHome, { fetch, spawn })(Date.now() + 60_000, { force: false });
    expect(requests.filter((r) => r.path === '/members/uncaptured/state').map((r) => JSON.parse(r.body!).rootKey)).toEqual([rootKeyFor(dismissed, mycoHome)]);
  });

  it('does not follow the origin of the repository around a waiting folder that is no longer one', async () => {
    const around = repository(path.join(base, 'away'), 'around', '../source'), inner = repository(around, 'inner', null), source = repository(around, 'source', null);
    for (const root of [inner, repository(path.join(base, 'away'), 'source', null)]) await join(['--root', root]);
    writeRegistryEntry({ ...readDeploymentMembership(SERVER_URL, mycoHome)!, version: REGISTRY_VERSION, projectId: 'proj_1', root: source }, { mycoHome });
    fs.rmSync(path.join(inner, '.git'), { recursive: true });
    await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
    expect(readRegistryEntry(inner, mycoHome)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('reads and starts no more for each waiting repository in an idle pass however many wait', async () => {
    const roots = Array.from({ length: 12 }, (_, n) => repository(path.join(base, 'away'), `waiting-${n}`, null));
    for (const root of roots) writeAutoJoinState({ root, rootKey: rootKeyFor(root, mycoHome), label: path.basename(root), serverUrl: SERVER_URL,
      outcome: 'outside_folders', reason: 'outside_folders', attemptAt: Date.now(), reportedAt: Date.now() }, mycoHome);
    const git = installLostGit(), read = spyOn(fs, 'readFileSync');
    try {
      await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
      expect(read.mock.calls.filter(([file]) => String(file).startsWith(autoJoinDir(mycoHome))).length).toBeWithin(roots.length, roots.length * 12);
    } finally { read.mockRestore(); git.restore(); }
    expect(git.started()).toBeWithin(1, roots.length + 1);
  });

  it('holds a repository with no remote until it is connected from "Needs you", then joins and delivers what it held', async () => {
    const root = repository(path.join(base, 'Repos'), 'notes', null);
    await runHook('session-start', { session_id: 'sess-n', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-n'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    // The attempt the hook asked for.
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'missed', reason: 'no_remote' });
    expect(uncaptured().map((r) => r.reason)).toEqual(['no_remote']);
    const told = await runHook('user-prompt-submit', { session_id: 'sess-n', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(told.stdout).toContain('it has no git remote');
    expect(listPending({ mycoHome, now: Date.now() }).map((p) => p.records)).toEqual([1]);

    // Connected from "Needs you": the machine's next attempt joins a project created for it.
    rig.env.sqlite.run(`INSERT OR REPLACE INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, 1, ?)`,
      [TEST_MACHINE_ID, JSON.stringify({ [rootKeyFor(root, mycoHome)]: '' }), `mem_${TEST_MACHINE_ID}`]);
    const next = await runHook('session-start', { session_id: 'sess-next', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-next'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(next.stdout).not.toContain('Connect it');
    expect(requested()).toContain(root);
    await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
    expect(readRegistryEntry(root, mycoHome)).not.toBeNull();
    expect(uncaptured()).toEqual([]);
    expect(rig.env.sqlite.query(`SELECT kind FROM events WHERE session_id = 'sess-n'`).all()).toEqual([{ kind: 'session.start' }, { kind: 'transcript.segment' }]);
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

  it.each(['no_remote', 'refused', 'archived', 'auto_create_off', 'repository_held'] as const)('asks nothing of a captured folder never asked about where a repository does not join (%s), holds its work, and asks again once the folder is removed', async (reason) => {
    const sql = (text: string, ...values: Array<string | number>) => rig.env.sqlite.run(text, values);
    const scratch = path.join(base, 'Repos', 'scratch'), member = `mem_${TEST_MACHINE_ID}`;
    const root = repository(scratch, 'widget', reason === 'no_remote' ? null : 'https://github.com/acme/widget.git');
    const known = repository(scratch, 'known', 'https://github.com/acme/known.git');
    sql("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/known','proj_1',1)");
    await enterProjects(rig.env.db, member, 'proj_1');
    if (reason === 'refused') sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO projects(project_id,name,created_at) SELECT 'proj_full_'||i,'full '||i,1 FROM n`, MAX_PROJECTS);
    if (reason === 'archived' || reason === 'repository_held') {
      sql("INSERT INTO projects(project_id,name,created_at,archived_at) VALUES('proj_other','other',1,?)", ...(reason === 'archived' ? [1] : [null as never]));
      sql("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/widget','proj_other',1)");
    }
    if (reason === 'auto_create_off') sql("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('capture.auto_create_projects','false',1,'mem_admin')");
    if (reason === 'archived') await enterProjects(rig.env.db, member, 'proj_other');
    sql(`UPDATE members SET role='member' WHERE id=?`, member);
    const prompt = async (session: string) => {
      const started = await runHook('session-start', { session_id: session, hook_event_name: 'SessionStart', transcript_path: transcript(root, session), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
      const asked = await runHook('user-prompt-submit', { session_id: session, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
      return (started.stdout + asked.stdout).includes('is not capturing this repository yet');
    };
    const listed = reason === 'repository_held' ? [] : ['widget'], missed: Awaited<ReturnType<typeof join>> = [{ root, result: 'missed', reason }];

    expect(await join(['--root', root])).toEqual(missed);
    expect([uncaptured().map((row) => row.label), await prompt('before')]).toEqual([listed, true]);

    const [folder] = enclosingFolders(root, [path.join(base, 'Repos')], mycoHome);
    sql(`INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES(?,'capture.quiet_folders',?,1,?)`, TEST_MACHINE_ID, JSON.stringify({ [folder!.key]: folder!.name }), member);
    expect(await join(['--root', root])).toEqual(missed);
    expect([folder!.name, uncaptured(), await prompt('during')]).toEqual(['scratch', [], false]);
    expect(listPending({ mycoHome, now: Date.now() }).map((held) => [held.root, held.sessions])).toEqual([[root, 2]]);
    expect((await join(['--root', known]))[0]).toMatchObject({ result: 'joined', projectId: 'proj_1' });

    sql(`DELETE FROM machine_settings WHERE leaf='capture.quiet_folders'`);
    expect(await join(['--root', root])).toEqual(missed);
    expect([uncaptured().map((row) => row.label), await prompt('after')]).toEqual([listed, true]);
  });

  it('leaves a repository a join already connected as it stands, wherever it lies, and reports none of it', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    await join(['--root', root]);
    const entry = readRegistryEntry(root, mycoHome);
    expect((await join(['--root', root]))[0]).toEqual({ root, result: 'connected' });
    expect(readRegistryEntry(root, mycoHome)).toEqual(entry);
    const elsewhere = repository(path.join(base, 'elsewhere'), 'gadget', 'https://github.com/acme/gadget.git');
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token, root: elsewhere, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
    expect((await join(['--root', elsewhere]))[0]).toEqual({ root: elsewhere, result: 'connected' });
    expect(uncaptured()).toEqual([]);
  });

  it('reads the folders the Deployment holds now before deciding, not the ones this machine last cached', async () => {
    const root = repository(path.join(base, 'elsewhere'), 'gadget', 'https://github.com/acme/gadget.git');
    // The folder is added on the dashboard, with one that cannot be read; this machine's cache still holds the old set.
    const loop = path.join(base, 'loop');
    fs.symlinkSync(loop, loop);
    rig.env.sqlite.run(`INSERT OR REPLACE INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.auto_join_roots', ?, 1, ?)`,
      [TEST_MACHINE_ID, JSON.stringify([path.join(base, 'Repos'), path.join(base, 'elsewhere'), loop]), `mem_${TEST_MACHINE_ID}`]);
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined' });
  });

  it('keeps a connection written while it asked, and writes none of its own', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    // `myco member join` connects the repository while the Deployment is answering the join.
    const racing: typeof rig.fetch = async (input, init) => {
      const answer = await rig.fetch(input, init);
      if (new Request(input, init).url.endsWith('/members/projects/resolve')) {
        writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token, root, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
      }
      return answer;
    };
    expect((await runAutoJoin(['--root', root], { mycoHome, fetch: racing, stdout: () => {}, stderr: () => {} }))[0]).toEqual({ root, result: 'connected' });
    expect(readRegistryEntry(root, mycoHome)?.projectId).toBe('proj_1');
  });

  it('tries a repository that did not join again only after the retry gap', async () => {
    const root = repository(path.join(base, 'Repos'), 'notes', null);
    await join(['--root', root]);
    const state = readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)!;
    const hook = (at: number) => runHook('user-prompt-submit', { session_id: `sess-${at}`, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn, now: () => at });
    await hook(state.attemptAt + AUTO_JOIN_RETRY_MS - 1);
    expect({ spawned, requested: requested() }).toEqual({ spawned: [], requested: [] });
    await hook(state.attemptAt + AUTO_JOIN_RETRY_MS);
    expect({ kicks: spawned.length, requested: requested() }).toEqual({ kicks: 1, requested: [root] });
  });

  it('sweeps the repositories met before auto-join once: joins the ones it captures and reports the rest', async () => {
    const inside = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const outside = repository(path.join(base, 'elsewhere'), 'gadget', 'https://github.com/acme/gadget.git');
    const connected = repository(path.join(base, 'Repos'), 'held', 'https://github.com/acme/held.git');
    await join(['--root', connected]);
    for (const root of [inside, outside, connected]) recordMissingMembership(root, { mycoHome });
    fs.rmSync(path.join(mycoHome, 'member', 'auto-join', 'sweep.json'));
    // The first hook on the machine kicks the join bucket, whose pass sweeps them first.
    await runHook('user-prompt-submit', { session_id: 'sess-w', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: inside }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(spawned.map((s) => s.args.slice(-5))).toEqual([joinKick()]);
    const results = await join(['--sweep']);
    expect(results.map((r) => [path.basename(r.root), r.result]).sort()).toEqual([['gadget', 'outside_folders'], ['widget', 'joined']]);
    // Once: a hook after it kicks nothing for the sweep.
    expect(sweepDone(mycoHome)).toBe(true);
    spawned = [];
    await runHook('user-prompt-submit', { session_id: 'sess-w2', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: outside }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(spawned).toEqual([]);
  });
});

describe('held capture reaches the project however the repository is connected', () => {
  const tx = (root: string, sessionId: string, lines: unknown[]): string => {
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
    const file = tx(root, 'sess-t', [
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

  it('a hook-sourced session keeps its prompt across the join: the tool call after the join names the prompt held before it', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const file = tx(root, 'sess-h', [{ type: 'user', message: { role: 'user', content: 'x' } }]);
    const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>) =>
      runHook(name, { session_id: 'sess-h', cwd: root, transcript_path: file, ...raw }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn, symbiont: 'windsurf' });
    await hook('session-start', { hook_event_name: 'SessionStart' });
    await hook('user-prompt-submit', { hook_event_name: 'UserPromptSubmit', prompt: 'held prompt' });
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined' });
    await hook('post-tool-use', { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/x' } });
    await hook('stop', { hook_event_name: 'Stop', last_assistant_message: 'done' });
    const prompts = rig.env.sqlite.query(`SELECT json_extract(payload,'$.promptId') AS prompt_id FROM events WHERE session_id='sess-h' AND kind='prompt'`).all() as Array<{ prompt_id: string }>;
    expect(prompts).toHaveLength(1);
    expect(rig.env.sqlite.query(`SELECT json_extract(payload,'$.promptId') AS prompt_id FROM events WHERE session_id='sess-h' AND kind='tool.use'`).all()).toEqual([{ prompt_id: prompts[0]!.prompt_id }]);
  });

  it('myco member join delivers what was held, and the Deployment forgets the repository', async () => {
    const root = repository(path.join(base, 'Repos'), 'notes', null);
    await runHook('session-start', { session_id: 'sess-m', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-m'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'missed', reason: 'no_remote' });
    expect(uncaptured()).toHaveLength(1);
    let kicked: readonly string[] = [];
    const start: DetachedSpawn = (_command, args) => { kicked = args; return { started: true, pid: process.pid }; };
    await runMemberCli(['join', '--project', 'proj_1', '--root', root, '--no-agents', '--no-worker'], { mycoHome, fetch: rig.fetch, spawn: start, stdout: () => {}, stderr: () => {} });
    expect(uncaptured()).toEqual([]);
    expect(listPending({ mycoHome, now: Date.now() })).toEqual([]);
    // No hook need follow for what was held to be sent.
    expect(kicked).toContain('proj_1');
    await runMemberCli(['drain', '--all'], { mycoHome, fetch: rig.fetch, spawn, stdout: () => {}, stderr: () => {} });
    expect(kindsOf('sess-m')).toEqual(['session.start', 'transcript.segment']);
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

  it('keys a repository with this machine\'s salt: another machine\'s key for the same path is another key', () => {
    const root = repository(path.join(base, 'Repos'), 'widget', null);
    const other = tempMycoHome();
    expect(rootKeyFor(root, mycoHome)).toMatch(/^[0-9a-f]{32}$/);
    expect(rootKeyFor(root, mycoHome)).toBe(rootKeyFor(root, mycoHome));
    expect(rootKeyFor(root, other)).not.toBe(rootKeyFor(root, mycoHome));
  });
});

describe('a capture folder reached through a link', () => {
  it('holds the repositories under the folder it links to', () => {
    const real = path.join(base, 'Repos');
    const link = path.join(base, 'linked-repos');
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, link);
    const root = repository(real, 'widget', null);
    expect(placeRepository({ root, rootKey: rootKeyFor(root, mycoHome) }, { autoJoinRoots: [link], connectRoots: {} })).toBe('eligible');
  });
});

describe('a repository that keeps missing', () => {
  const prompt = (root: string, sessionId: string) =>
    runHook('user-prompt-submit', { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, sessionId) }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
  const row = () => rig.env.sqlite.query(`SELECT reason, held, misses FROM uncaptured_roots`).get() as { reason: string; held: string; misses: number } | null;

  it('is tried again only once its settings change, not on every hook, and the session is told why', async () => {
    rig.env.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('capture.auto_create_projects', 'false', 1, 'mem_admin')`);
    rig.env.sqlite.run(`UPDATE members SET role = 'member' WHERE id = ?`, [`mem_${TEST_MACHINE_ID}`]);
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const key = rootKeyFor(root, mycoHome);
    // Connected from "Needs you", and still refused: the Deployment keeps creation with admins.
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify({ [key]: '' }), `mem_${TEST_MACHINE_ID}`]);
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'missed', reason: 'auto_create_off' });
    const hooks = [];
    for (let i = 0; i < 4; i += 1) hooks.push(await prompt(root, `sess-${i}`));
    expect(spawned).toEqual([]);
    expect(hooks[0]!.stdout).toContain('creates projects only on its dashboard');
    // Told to connect it to a named project now: tried at once.
    cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': [path.join(base, 'Repos')], 'capture.connect_roots': { [key]: 'proj_1' } } }, mycoHome);
    await prompt(root, 'sess-5');
    expect(spawned).toHaveLength(1);
  });

  it('waits twice as long after each repeat of the same miss, to an hour, and starts over on a new reason', async () => {
    const root = repository(path.join(base, 'Repos'), 'notes', null);
    const key = rootKeyFor(root, mycoHome);
    const waits: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      await join(['--root', root]);
      const state = readAutoJoinState(key, mycoHome, SERVER_URL)!;
      waits.push(Math.round((state.nextAttemptAt! - state.attemptAt) / 60_000));
    }
    expect(waits).toEqual([2, 4, 8, 16, 32, 60, 60]);
    // A hook starts no attempt before the backed-off one is due.
    const last = readAutoJoinState(key, mycoHome, SERVER_URL)!;
    const at = (t: number) => runHook('user-prompt-submit', { session_id: `sess-${t}`, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, `sess-${t}`) }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn, now: () => t });
    await at(last.attemptAt + AUTO_JOIN_RETRY_MS);
    expect(spawned).toEqual([]);
    await at(last.nextAttemptAt!);
    expect(spawned).toHaveLength(1);
    spawned = [];
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.auto_join_roots', ?, 1, ?) ON CONFLICT (machine_id, leaf) DO UPDATE SET value = excluded.value`,
      [TEST_MACHINE_ID, JSON.stringify([path.join(base, 'elsewhere')]), `mem_${TEST_MACHINE_ID}`]);
    await join(['--root', root]);
    const after = readAutoJoinState(key, mycoHome, SERVER_URL)!;
    expect({ outcome: after.outcome, wait: Math.round((after.nextAttemptAt! - after.attemptAt) / 60_000) }).toEqual({ outcome: 'outside_folders', wait: 2 });
  });

  it('keeps the hold the machine reports on its row across attempts, and counts sessions, not attempts', async () => {
    const root = repository(path.join(base, 'Repos'), 'busy', null);
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const at = Date.now();
    await prompt(root, 'sess-a');
    await prompt(root, 'sess-b');
    await prompt(root, 'sess-b');
    await join(['--root', root]);
    expect(row()).toEqual({ reason: 'no_remote', held: 'held', misses: 2 });
    const ctx = { agent: 'claude-code', sessionId: 'sess-f', stage: pendingSpool(repo, { login: {}, mycoHome, now: at })!.stagerFor('sess-f'), now: () => at };
    appendPending(repo, 'sess-f', Array.from({ length: PENDING_MAX_RECORDS }, () => sessionStartEvent(ctx, { startedAt: at, originPath: root })), undefined, { login: {}, mycoHome, now: at });
    pendingSpool(repo, { login: {}, mycoHome, now: at });
    await join(['--root', root]);
    expect(row()).toEqual({ reason: 'no_remote', held: 'full', misses: 2 });
    // A second attempt says the same: the row stays full.
    await join(['--root', root]);
    expect(row()).toEqual({ reason: 'no_remote', held: 'full', misses: 2 });
    const told = () => captureHealthChecks(mycoHome, [], Date.now(), new Set())[0]!;
    expect(told().summary).toContain('Nothing new is held there');
    // What is held is told with no record beside it, and beside one that can't be read.
    fs.rmSync(path.join(autoJoinDir(mycoHome), 'states'), { recursive: true });
    const damaged = pendingDir('0'.repeat(32), mycoHome, SERVER_URL);
    fs.mkdirSync(damaged, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(damaged, 'pending.json'), '{', { mode: 0o600 });
    const nameless = pendingDir('1'.repeat(32), mycoHome, SERVER_URL);
    fs.mkdirSync(path.join(nameless, 'events'), { recursive: true, mode: 0o700 });
    expect(told()).toMatchObject({ status: 'warn', summary: expect.stringContaining(`in ${root}: Myco has not asked`) });
    const setup = renderSetupStatus(await observeSetupStatus(mycoHome, {})).join('\n');
    expect([told().summary!, setup].map(words => [damaged, nameless, root].map(place => words.includes(place)))).toEqual([[true, true, true], [true, true, true]]);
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

  it('keeps out a repository that never connected, telling only a server that was already asked about it', async () => {
    const { fetch, requests } = recordingFetch(rig.fetch), output = { mycoHome, fetch, spawn, stdout: () => {}, stderr: () => {} };
    const works = (root: string, id: string) => runHook('user-prompt-submit', { session_id: id, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, id) }, { helpers: 'run', fetch, helperSpawn: spawn });
    const diary = repository(path.join(base, 'Repos'), 'diary', 'https://github.com/acme/diary.git');
    await runMemberCli(['leave'], { ...output, cwd: diary });
    await works(diary, 'sess-diary');
    expect({ requests, spawned, pending: listPending({ mycoHome, now: Date.now() }) }).toEqual({ requests: [], spawned: [], pending: [] });
    // Also where a server still holds a connection for it: only a join there ends it.
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify({ [rootKeyFor(diary, mycoHome)]: '' }), `mem_${TEST_MACHINE_ID}`]);
    expect((await runAutoJoin(['--root', diary], { ...output, cwd: diary }))[0]).toMatchObject({ result: 'left' });
    // One outside the capture folders waits in "Needs you", with what it captured held: leaving ends both.
    const notes = repository(path.join(base, 'elsewhere'), 'notes', 'https://github.com/acme/notes.git');
    await works(notes, 'sess-notes').then(() => runAutoJoin(['--root', notes], { ...output, cwd: notes }));
    const waiting = () => [rig.env.sqlite.query('SELECT label FROM uncaptured_roots').all().length, listPending({ mycoHome, now: Date.now() }).length];
    expect(waiting()).toEqual([1, 1]);
    await runMemberCli(['leave'], { ...output, cwd: notes });
    expect(waiting()).toEqual([0, 0]);
    // A server that was only asked about it was never sent anything.
    expect(repositorySentTo(notes, mycoHome)).toBeUndefined();
  });

  it('is not taken for kept out when a background join has just connected it', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    await join(['--root', root]);
    expect(await keepOut(root, { mycoHome, now: Date.now(), fetch: rig.fetch }, () => {})).toBeNull();
    expect(repositorySentTo(root, mycoHome)).toBeUndefined();
  });

  it('is told on a terminal where it sent before once "Needs you" connects it to another server, and no hook or request says so', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const earlier = await rig.otherMachine();
    writeRegistryEntry({ version: REGISTRY_VERSION, root, projectId: 'proj_earlier', serverUrl: 'https://work.example', token: earlier.token, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const { fetch, requests } = recordingFetch(rig.fetch);
    const answered: string[] = [];
    const output = { mycoHome, cwd: root, fetch, spawn, stdout: (line: string) => { answered.push(line); }, stderr: (line: string) => { answered.push(line); } };
    const connect = { [rootKeyFor(root, mycoHome)]: '' };
    const connected = () => cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': [path.join(base, 'Repos')], 'capture.connect_roots': connect } }, mycoHome);
    // A connection the other server kept from before does not take the repository back once it is left.
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify(connect), `mem_${TEST_MACHINE_ID}`]);
    connected();
    await runMemberCli(['leave', '--root', root], output);
    expect((await runAutoJoin(['--root', root], output))[0]).toMatchObject({ result: 'left' });
    answered.length = 0;
    requests.length = 0;
    connected();
    const hook = async (name: Parameters<typeof runHook>[0], event: string, more = {}) => {
      const { stdout, stderr } = await runHook(name, { session_id: 'sess-w', hook_event_name: event, cwd: root, transcript_path: transcript(root, 'sess-w'), ...more }, { helpers: 'run', fetch, helperSpawn: spawn });
      answered.push(stdout, stderr);
    };
    await hook('session-start', 'SessionStart');
    expect((await runAutoJoin(['--root', root], output))[0]).toMatchObject({ result: 'joined' });
    await hook('session-start', 'SessionStart');
    await hook('user-prompt-submit', 'UserPromptSubmit', { prompt: 'where did this repository send before?' });
    await hook('stop', 'Stop');
    await runMemberCli(['export'], output);
    expect(readRegistryEntry(root, mycoHome)?.serverUrl).toBe(SERVER_URL);
    expect(requests.map((request) => request.path)).toContain('/context/prompt');
    const log = helperLogPath(mycoHome);
    const carried = JSON.stringify([answered, requests, fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '']);
    for (const word of ['work.example', 'proj_earlier', 'until now', 'still there']) expect({ word, carried: carried.includes(word) }).toEqual({ word, carried: false });
    answered.length = 0;
    await runMemberCli(['status'], { ...output, terminal: true });
    expect(answered.filter((line) => line.includes('work.example'))).toEqual([expect.stringContaining(`${root} sent to https://work.example before. Some of your sessions may still be there;`)]);
  });

  it('is joined again by myco member join, which ends even a logout opt-out', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    await join(['--root', root]);
    await runMemberCli(['leave', '--root', root], { mycoHome, cwd: root, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
    markLeft(rootKeyFor(root, mycoHome), mycoHome, Date.now(), { explicitJoinOnly: true });
    expect(isLeft(rootKeyFor(root, mycoHome), mycoHome)).toBe(true);
    await runMemberCli(['join', '--project', 'proj_1', '--root', root, '--no-agents', '--no-worker'], { mycoHome, fetch: rig.fetch, spawn, stdout: () => {}, stderr: () => {} });
    expect(isLeft(rootKeyFor(root, mycoHome), mycoHome)).toBe(false);
  });
});

describe('the machine salt', () => {
  it('is one salt among racing processes, never read part-written, and a broken one is replaced rather than hashed with', async () => {
    const script = path.join(mycoHome, 'salt.ts');
    const module = path.resolve('packages/myco/src/member/auto-join.ts');
    fs.writeFileSync(script, `import { machineSalt } from ${JSON.stringify(module)};\nprocess.stdout.write(machineSalt(${JSON.stringify(mycoHome)}));\n`);
    const racers = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'ignore' }));
    const salts = await Promise.all(racers.map(async (p) => { await p.exited; return new Response(p.stdout).text(); }));
    expect(new Set(salts).size).toBe(1);
    expect(salts[0]).toMatch(/^[0-9a-f]{64}$/);
    // A salt cut short by a crash of a build that wrote it in place.
    const other = tempMycoHome();
    fs.mkdirSync(path.join(other, 'member', 'auto-join'), { recursive: true });
    fs.writeFileSync(path.join(other, 'member', 'auto-join', 'salt'), '');
    expect(machineSalt(other)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the pending spool', () => {
  it('uses a held prompt receipt for the first joined tool hook before replay', async () => {
    const root = repository(path.join(base, 'Repos'), 'joined-prompt-receipt', 'https://github.com/acme/joined-prompt-receipt.git');
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const at = Date.now();
    const sessionId = 'sess-receipt';
    const promptId = mintId();
    const held = pendingSpool(repo, { login: {}, mycoHome, now: at })!;
    appendPending(repo, sessionId, [promptEvent({ agent: 'windsurf', sessionId, stage: held.stagerFor(sessionId), now: () => at },
      { promptId, text: 'held prompt' })], (state) => { state.promptId = promptId; }, { login: {}, mycoHome, now: at });
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token,
      root, machineId: TEST_MACHINE_ID, joinedAt: at, updatedAt: at }, { mycoHome });

    await runHook('post-tool-use', { session_id: sessionId, hook_event_name: 'PostToolUse', cwd: root,
      tool_name: 'Read', tool_input: { file_path: '/x' } }, { fetch: rig.fetch, helpers: 'record', symbiont: 'windsurf' });
    const live = new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER_URL }, { mycoHome });
    expect(live.readRecords(sessionId).map((record) => record?.kind)).toEqual(['tool.use']);
    expect(live.readRecords(sessionId)[0]?.payload).toMatchObject({ promptId });
    expect(held.readRecords(sessionId)).toHaveLength(1);
  });

  it('captures a joined hook before held cleanup runs, and retains the old record on cleanup failure', async () => {
    const root = repository(path.join(base, 'Repos'), 'joined-cleanup-eio', 'https://github.com/acme/joined-cleanup-eio.git');
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const at = Date.now();
    const held = pendingSpool(repo, { login: {}, mycoHome, now: at })!;
    const old = sessionStartEvent({ agent: 'claude-code', sessionId: 'sess-cleanup', stage: held.stagerFor('sess-cleanup'), now: () => at },
      { startedAt: at, originPath: root });
    appendPending(repo, 'sess-cleanup', [old], undefined, { login: {}, mycoHome, now: at });
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token,
      root, machineId: TEST_MACHINE_ID, joinedAt: at, updatedAt: at }, { mycoHome });
    const remove = fs.rmSync.bind(fs);
    let sawLiveAtCleanup = false;
    const fault = spyOn(fs, 'rmSync').mockImplementation(((file: fs.PathLike, options?: fs.RmOptions) => {
      if (String(file) === path.join(pendingDir(repo.rootKey, mycoHome, SERVER_URL), 'pending.json')) {
        sawLiveAtCleanup = new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER_URL }, { mycoHome }).readRecords('sess-cleanup').length === 2;
        throw Object.assign(new Error('injected cleanup failure'), { code: 'EIO' });
      }
      return remove(file, options);
    }) as typeof fs.rmSync);
    try {
      const captured = await runHook('session-start', { session_id: 'sess-cleanup', hook_event_name: 'SessionStart', cwd: root, transcript_path: transcript(root, 'sess-cleanup') },
        { fetch: rig.fetch, helpers: 'run' });
      expect(captured.stderr).toContain('held migration failed');
      expect(captured.stderr).not.toContain('session-start error');
      expect(sawLiveAtCleanup).toBe(true);
      expect(rig.env.sqlite.query(`SELECT kind FROM events WHERE session_id = 'sess-cleanup'`).all()).toEqual([{ kind: 'session.start' }, { kind: 'session.start' }, { kind: 'transcript.segment' }]);
      expect(fs.existsSync(path.join(pendingDir(repo.rootKey, mycoHome, SERVER_URL), 'pending.json'))).toBe(true);
    } finally { fault.mockRestore(); }
  });

  it('keeps more than 2,000 joined hooks after a deleted held blob and delivers every movable record', async () => {
    const root = repository(path.join(base, 'Repos'), 'joined-many', 'https://github.com/acme/joined-many.git');
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const at = Date.now();
    const held = pendingSpool(repo, { login: {}, mycoHome, now: at })!;
    const sessionId = 'sess-many';
    const missing = promptEvent({ agent: 'claude-code', sessionId, stage: held.stagerFor(sessionId), now: () => at },
      { promptId: mintId(), text: 'held'.repeat(80_000) });
    appendPending(repo, sessionId, [missing], undefined, { login: {}, mycoHome, now: at });
    fs.unlinkSync(missing.blobSource!.path);
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token,
      root, machineId: TEST_MACHINE_ID, joinedAt: at, updatedAt: at }, { mycoHome });
    const transcriptPath = transcript(root, sessionId);
    const furtherHooks = PENDING_MAX_RECORDS + 1;
    for (let i = 0; i < furtherHooks; i++) {
      const run = await runHook('session-start', { session_id: sessionId, hook_event_name: 'SessionStart', cwd: root, transcript_path: transcriptPath },
        { fetch: rig.fetch, helpers: 'record' });
      expect(run.stderr).not.toContain('not retained');
    }
    const live = new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER_URL }, { mycoHome });
    expect(live.readRecords(sessionId)).toHaveLength(furtherHooks);
    expect(flushPending(repo.rootKey, live, { mycoHome, now: at })).toBe(1);
    expect(live.readRecords(sessionId)).toHaveLength(furtherHooks + 1);
    const client = new ServerClient({ serverUrl: SERVER_URL, token: rig.token, projectId: 'proj_1' }, rig.fetch);
    const logs = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await live.drainSession(sessionId, client, unboundedBudget(), { now: () => at });
      expect(rig.rows('events')).toBeGreaterThanOrEqual(furtherHooks);
      expect(await live.drainSession(sessionId, client, unboundedBudget(), { now: () => at + 60_000 })).toMatchObject({ remaining: 0 });
      expect(rig.rows('events')).toBe(furtherHooks);
      expect(readCaptureLoss(live.dir)).toMatchObject({ readable: true, payloads: 1 });
    } finally { logs.mockRestore(); }
  }, 180_000);

  it('routes a joined hook to live delivery while an older held blob is unreadable', async () => {
    const root = repository(path.join(base, 'Repos'), 'joined-held', 'https://github.com/acme/joined-held.git');
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const at = Date.now();
    const held = pendingSpool(repo, { login: {}, mycoHome, now: at })!;
    const old = promptEvent({ agent: 'claude-code', sessionId: 'sess-order', stage: held.stagerFor('sess-order'), now: () => at },
      { promptId: mintId(), text: 'held'.repeat(80_000) });
    const transcriptPath = transcript(root, 'sess-order');
    appendPending(repo, 'sess-order', [old], undefined, { login: {}, mycoHome, now: at });
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token,
      root, machineId: TEST_MACHINE_ID, joinedAt: at, updatedAt: at }, { mycoHome });
    const read = fs.readFileSync.bind(fs);
    const fault = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === old.blobSource!.path) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
      return Reflect.apply(read, fs, args);
    }) as typeof fs.readFileSync);
    try {
      const captured = await runHook('session-start', { session_id: 'sess-order', hook_event_name: 'SessionStart', cwd: root, transcript_path: transcriptPath },
        { fetch: rig.fetch, helpers: 'record' });
      expect(captured.stderr).not.toContain('not retained');
      expect(held.readRecords('sess-order')).toHaveLength(1);
      expect(new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER_URL }, { mycoHome }).readRecords('sess-order').map((record) => record?.kind)).toEqual(['session.start']);
    } finally { fault.mockRestore(); }
    expect(flushPending(repo.rootKey, new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER_URL }, { mycoHome }), { mycoHome, now: at })).toBe(1);
    await runHook('session-start', { session_id: 'sess-order', hook_event_name: 'SessionStart', cwd: root, transcript_path: transcriptPath },
      { fetch: rig.fetch, helpers: 'record' });
    const records = new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER_URL }, { mycoHome }).readRecords('sess-order');
    expect(records.map((record) => record?.kind)).toEqual(['prompt', 'session.start', 'session.start']);
    expect(records[0]?.eventId).toBe(old.envelope.eventId);
  });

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
      summary: expect.stringContaining(`1 session waits on this machine in ${root}: ${SERVER_URL} has no room left in its database. Nothing is lost`), detail: expect.stringMatching(/^1 session waits/) });
    // Overdue, it is started by the folder's next hook: no drain reaches a folder with no Project.
    expect(captureHealthChecks(mycoHome, [], next! + 1, new Set())[0]!.summary).toContain('the next agent activity there starts it.');
    const status: string[] = [];
    await runMemberCli(['status', '--all'], { mycoHome, stdout: (l) => status.push(l), stderr: () => {} });
    expect(status.find((line) => line.startsWith(`not joined: ${root}`))).toContain('has no room left in its database; tried again by itself');
    full = false;
    now = next!;
    await pass();
    expect({ joined: readRegistryEntry(root, mycoHome) !== null, held: listPending({ mycoHome, now }).filter((held) => held.serverUrl === SERVER_URL), requested: requested() }).toEqual({ joined: true, held: [], requested: [] });
  });

  it('counts against held capture only the time the Deployment answered while it was held', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', null);
    const start = Date.now();
    const HOUR = 3_600_000;
    const attempt = (hour: number, fetch: typeof rig.fetch) => runAutoJoin(['--root', root], { mycoHome, now: () => start + hour * HOUR, fetch, spawn, stdout: () => {}, stderr: () => {} });
    const offline = async () => { throw new Error('offline'); };
    await attempt(0, offline);
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const ctx = { agent: 'claude-code', sessionId: 'sess-t', stage: pendingSpool(repo, { login: {}, mycoHome, now: start + 7 * HOUR })!.stagerFor('sess-t'), now: () => start };
    appendPending(repo, 'sess-t', [sessionStartEvent(ctx, { startedAt: start, originPath: root })], undefined, { login: {}, mycoHome, now: start + 7 * HOUR });
    await attempt(8, rig.fetch);
    await attempt(11, offline);
    await attempt(14, rig.fetch);
    const end = start + 11 * HOUR + PENDING_TTL_MS;
    expect(listPending({ mycoHome, now: end - 1 })).toMatchObject([{ discardAfter: end }]);
    expect(listPending({ mycoHome, now: end })).toEqual([]);
  });

  it('counts an answer for the member the Deployment gave it to, though someone else signs in before it comes', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', null);
    const at = Date.now(), first = readDeploymentMembership(SERVER_URL, mycoHome)!;
    const signIn = (memberId: string) => writeDeploymentMembership({ ...first, memberId, updatedAt: at }, { mycoHome });
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    for (const memberId of ['mem_first', 'mem_second']) {
      const login = { memberId };
      const ctx = { agent: 'claude-code', sessionId: memberId, stage: pendingSpool(repo, { login, mycoHome, now: at })!.stagerFor(memberId), now: () => at };
      appendPending(repo, memberId, [sessionStartEvent(ctx, { startedAt: at, originPath: root })], undefined, { login, mycoHome, now: at });
    }
    signIn('mem_first');
    let answered = 0;
    const fetch: typeof rig.fetch = async (input, init) => {
      const answer = await rig.fetch(input, init);
      if (new Request(input, init).url.endsWith(RESOLVE_PROJECT_PATH)) { signIn('mem_second'); answered += 1; }
      return answer;
    };
    await runAutoJoin(['--root', root], { mycoHome, now: () => at, fetch, spawn, stdout: () => {}, stderr: () => {} });
    expect(answered).toBe(1);
    expect(listPending({ mycoHome, now: at })).toMatchObject([{ discardAfter: null }]);
    signIn('mem_first');
    expect(listPending({ mycoHome, now: at })).toMatchObject([{ discardAfter: at + PENDING_TTL_MS }]);
  });

  describe('while the Deployment cannot answer', () => {
    let now: number;
    let answers: typeof rig.fetch;
    const down = async () => Response.json({ code: 'unavailable' }, { status: 503, headers: { 'x-myco-protocol': '1' } });
    const pass = async () => await joinPass(mycoHome, { fetch: (input, init) => answers(input, init), now: () => now, spawn })(now + 60_000, { force: false }) as HelperPassResult;
    const session = (root: string, id: string) => runHook('session-start', { session_id: id, hook_event_name: 'SessionStart', transcript_path: transcript(root, id), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    const captured = () => rig.env.sqlite.query('SELECT session_id, machine_id FROM sessions ORDER BY session_id').all();
    /** A repository a hook met, whose join was answered 503. */
    async function heldRepository(name = 'widget'): Promise<string> {
      const root = repository(path.join(base, 'Repos'), name, `https://github.com/acme/${name}.git`);
      await session(root, `sess-${name}`);
      now = Date.now();
      await pass();
      return root;
    }
    const stateFile = (root: string) => path.join(autoJoinDir(mycoHome), 'states', path.basename(path.dirname(pendingDir(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL))), `${rootKeyFor(root, mycoHome)}.json`);
    beforeEach(() => { answers = down; });

    it.each(['missing', 'damaged', 'as an older version wrote it'])('keeps held capture whose join state is %s, and joins by itself once it answers', async (kind) => {
      const root = await heldRepository();
      const { hold: _hold, ...older } = readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)!;
      if (kind === 'missing') fs.rmSync(stateFile(root));
      else if (kind === 'damaged') fs.writeFileSync(stateFile(root), '{oops');
      else writeAutoJoinState(older, mycoHome);
      fs.rmSync(path.join(autoJoinDir(mycoHome), 'requests'), { recursive: true, force: true });
      now += 2 * PENDING_TTL_MS;
      expect(listPending({ mycoHome, now })).toMatchObject([{ records: 1, discardAfter: null }]);
      expect((await pass()).nextLook?.()).toBeGreaterThan(now);
      answers = rig.fetch;
      now = (await pass()).nextLook!()!;
      await pass();
      expect(captured()).toEqual([{ session_id: 'sess-widget', machine_id: TEST_MACHINE_ID }]);
    });

    it('keeps the capture of a folder that was renamed until nothing could ask about it for ninety days, waiting for no look at it', async () => {
      const root = await heldRepository();
      fs.renameSync(root, `${root}-renamed`);
      fs.rmSync(path.join(autoJoinDir(mycoHome), 'states'), { recursive: true });
      now += 2 * PENDING_TTL_MS;
      const joins = () => kickWaitingProjects(mycoHome, { projectId: 'proj_other', serverUrl: SERVER_URL }, { now: () => now, spawn }).length;
      expect(joins()).toBe(1);
      expect((await pass()).nextLook?.()).toBeUndefined();
      const end = now + PENDING_UNASKED_TTL_MS;
      now = end - 1;
      expect(joins()).toBe(0);
      expect(listPending({ mycoHome, now })).toMatchObject([{ records: 1, discardAfter: end }]);
      now = end;
      await pass();
      expect(listPending({ mycoHome, now })).toEqual([]);
    });

    it.each(['could not be answered', 'was turned down'])('looks again at a join another process had in hand when it came due, whose last try %s', async (last) => {
      const root = await heldRepository();
      const { hold: _hold, ...state } = readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)!;
      if (last === 'was turned down') writeAutoJoinState({ ...state, outcome: 'missed' }, mycoHome);
      now += 3_600_000;
      answers = rig.fetch;
      const other = takeRepositoryLock(rootKeyFor(root, mycoHome), mycoHome)!;
      const { nextLook } = await pass();
      expect(nextLook!()).toBeGreaterThan(now);
      other.release();
      now = nextLook!()!;
      expect((await pass()).nextLook?.()).toBeUndefined();
      expect(captured()).toEqual([{ session_id: 'sess-widget', machine_id: TEST_MACHINE_ID }]);
    });

    it('hands a first delivery it could not take to the project\'s own helper, which sends it', async () => {
      const root = await heldRepository();
      now += 3_600_000;
      answers = (input, init) => new URL(new Request(input, init).url).pathname === '/events' ? down() : rig.fetch(input, init);
      const started: string[][] = [];
      const start: DetachedSpawn = (_command, args) => { started.push([...args]); return { started: true, pid: process.pid }; };
      await joinPass(mycoHome, { fetch: (input, init) => answers(input, init), now: () => now, spawn: start })(now + 60_000, { force: false });
      const { projectId } = readRegistryEntry(root, mycoHome)!;
      expect({ captured: captured(), started: started.map((args) => args.slice(args.indexOf('--project'), args.indexOf('--project') + 2)) }).toEqual({ captured: [], started: [['--project', projectId]] });
      answers = rig.fetch;
      await runHelperVerb(started[0]!.slice(started[0]!.indexOf('helper') + 1), { fetch: rig.fetch, now: () => now, sleep: async (ms) => { now += ms; }, spawn: start, keepStderr: true });
      expect(captured()).toEqual([{ session_id: 'sess-widget', machine_id: TEST_MACHINE_ID }]);
    });

    it('tries at once a join whose retry came due while the pass was busy with another', async () => {
      const root = await heldRepository();
      const due = readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)!.nextAttemptAt!;
      await session(repository(path.join(base, 'Repos'), 'gadget', 'https://github.com/acme/gadget.git'), 'sess-gadget');
      now = due - 1;
      answers = (input, init) => { now = due + 500; return rig.fetch(input, init); };
      expect((await pass()).nextLook?.()).toBeLessThanOrEqual(now);
      await pass();
      expect(readRegistryEntry(root, mycoHome)).not.toBeNull();
    });

    it('keeps trying a join whose login it could not renew, and leaves one it refused until the person signs in again', async () => {
      const root = await heldRepository();
      let refresh: () => Promise<Response> = down;
      answers = async (input, init) => {
        const { pathname } = new URL(new Request(input, init).url);
        return pathname === '/tokens/refresh' ? refresh() : pathname === RESOLVE_PROJECT_PATH ? Response.json({ code: 'unauthorized' }, { status: 401 }) : rig.fetch(input, init);
      };
      now += 3_600_000;
      expect((await pass()).nextLook?.()).toBeGreaterThan(now);
      refresh = async () => Response.json({ code: 'unauthorized' }, { status: 401 });
      now += 3_600_000;
      expect((await pass()).nextLook?.()).toBeUndefined();
      expect({ joined: readRegistryEntry(root, mycoHome), held: listPending({ mycoHome, now }).length }).toEqual({ joined: null, held: 1 });
      // The person signs in again.
      writeDeploymentMembership({ ...readDeploymentMembership(SERVER_URL, mycoHome)!, ...await rig.renewedToken(), refreshTerminal: false, expiresAt: now + 86_400_000 }, { mycoHome });
      answers = rig.fetch;
      now = Math.max(now + 1, (await pass()).nextLook?.() ?? 0);
      await pass();
      expect(readRegistryEntry(root, mycoHome)).not.toBeNull();
    });

    it('leaves a join tried by hand to the helper, which a pass before the retry is due and a clock set back do not end', async () => {
      const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
      now = Date.now();
      spawned = [];
      await runAutoJoin(['--root', root], { mycoHome, now: () => now, fetch: down, spawn, stdout: () => {}, stderr: () => {} });
      expect(spawned.map(({ args }) => args.slice(-joinKick().length))).toEqual([joinKick()]);
      expect((await pass()).nextLook?.()).toBeGreaterThan(now);
      answers = rig.fetch;
      now -= 86_400_000;
      await pass();
      expect(readRegistryEntry(root, mycoHome)).not.toBeNull();
    });
  });

  it('lands a hook\'s capture after what was held, when the connection is written but not yet settled', () => {
    const root = repository(path.join(base, 'Repos'), 'widget', null);
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const at = Date.now();
    const ctx = (sessionId: string) => ({ agent: 'claude-code', sessionId, stage: pendingSpool(repo, { login: {}, mycoHome, now: at })!.stagerFor(sessionId), now: () => at });
    appendPending(repo, 'sess-o', [sessionStartEvent(ctx('sess-o'), { startedAt: at, originPath: root })], undefined, { login: {}, mycoHome, now: at });
    // The join wrote the connection and has not moved the held capture.
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token, root, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const late = promptEvent({ ...ctx('sess-o'), now: () => at + 1 }, { promptId: mintId(), text: 'after' });
    expect(appendPending(repo, 'sess-o', [late], undefined, { login: {}, mycoHome, now: at + 1 })).toBe('project');
    const into = new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER_URL }, { mycoHome });
    expect(into.readRecords('sess-o').map((r) => r?.kind)).toEqual(['prompt']);
    expect(flushPending(repo.rootKey, into, { mycoHome, now: at + 2 })).toBe(1);
    expect(into.readRecords('sess-o').map((r) => r?.kind)).toEqual(['session.start', 'prompt']);
  });

  it('lands a hook\'s capture in the project\'s spool when the join connects the repository while the hook runs', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const at = Date.now();
    // The hook began before the join: it reads the pending spool and stages through it.
    const stage = pendingSpool(repo, { login: {}, mycoHome, now: at })!.stagerFor('sess-r');
    const [joined] = await join(['--root', root]);
    const projectId = (joined as { projectId: string }).projectId;
    expect(appendPending(repo, 'sess-r', [sessionStartEvent({ agent: 'claude-code', sessionId: 'sess-r', stage, now: () => at }, { startedAt: at, originPath: root })], undefined, { login: {}, mycoHome, now: at })).toBe('project');
    expect(new MemberSpool({ projectId: projectId, serverUrl: SERVER_URL }, { mycoHome }).readRecords('sess-r').map((r) => (r !== null && "kind" in r ? r.kind : null))).toEqual(['session.start']);
    expect(listPending({ mycoHome, now: at })).toEqual([]);
  });

  it('says when it holds nothing more, past the cap or with age: in the session, in status, and on the Deployment\'s row', async () => {
    const full = repository(path.join(base, 'Repos'), 'busy', null);
    const old = repository(path.join(base, 'Repos'), 'stale', null);
    const at = Date.now();
    const ctx = (root: string, createdAt: number = at) => ({ agent: 'claude-code', sessionId: 'sess-f', stage: pendingSpool({ root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL }, { login: {}, mycoHome, now: createdAt })!.stagerFor('sess-f'), now: () => createdAt });
    const many = Array.from({ length: PENDING_MAX_RECORDS }, () => sessionStartEvent(ctx(full), { startedAt: at, originPath: full }));
    appendPending({ root: full, rootKey: rootKeyFor(full, mycoHome), serverUrl: SERVER_URL }, 'sess-f', many, undefined, { login: {}, mycoHome, now: at });
    appendPending({ root: old, rootKey: rootKeyFor(old, mycoHome), serverUrl: SERVER_URL }, 'sess-f', [sessionStartEvent(ctx(old, at - PENDING_TTL_MS - 1), { startedAt: at, originPath: old })], undefined, { login: {}, mycoHome, now: at - PENDING_TTL_MS - 1 });
    await join(['--root', full]);
    recordJoinEvidence([rootKeyFor(old, mycoHome)], SERVER_URL, 'answered', readDeploymentMembership(SERVER_URL, mycoHome), { mycoHome, now: at - PENDING_TTL_MS - 1 });
    const prompt = await runHook('user-prompt-submit', { session_id: 'sess-n1', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: full, transcript_path: transcript(full, 'sess-n1') }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(prompt.stdout).toContain('is no longer held');
    expect(prompt.stderr).toContain("this hook's capture was not retained");
    expect(prompt.stdout).toContain("this hook's capture was not retained");
    // The cap is found by the hook, the age by any read of the spool; the next attempt tells the Deployment.
    listPending({ mycoHome, now: at });
    for (const root of [full, old]) await join(['--root', root]);
    expect(rig.env.sqlite.query(`SELECT label, held FROM uncaptured_roots ORDER BY label`).all()).toEqual([{ label: 'busy', held: 'full' }, { label: 'stale', held: 'expired' }]);
    // Told once: a later attempt says it no more.
    const spy = recordingFetch(rig.fetch);
    await runAutoJoin(['--root', full], { mycoHome, fetch: spy.fetch, stdout: () => {}, stderr: () => {} });
    expect(spy.requests.filter((r) => r.path === '/members/uncaptured/state')).toEqual([]);
    const lines: string[] = [];
    await runMemberCli(['status', '--all'], { mycoHome, stdout: (l) => lines.push(l), stderr: () => {} });
    expect(lines.filter((l) => l.startsWith('held no more:')).map((l) => l.split(' — ')[0])).toEqual(expect.arrayContaining([`held no more: ${full} (${SERVER_URL})`, `held no more: ${old} (${SERVER_URL})`]));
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

  it('is shown by `myco member status`, with when it is discarded', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', null);
    await runHook('session-start', { session_id: 'sess-s', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-s'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    await join(['--root', root]);
    const lines: string[] = [];
    await runMemberCli(['status', '--all'], { mycoHome, stdout: (l) => lines.push(l), stderr: () => {} });
    expect(lines).toContain(`default:    ${SERVER_URL} (new repositories join it)`);
    expect(lines.some((l) => l.startsWith(`not joined: ${root} — no_remote`))).toBe(true);
    expect(lines.some((l) => l.startsWith(`pending:    ${root} (${SERVER_URL}) — 1 event(s) in 1 session(s) waiting to join since`) && l.includes('discarded after'))).toBe(true);
  });
});

describe('the default Deployment', () => {
  it('is recorded when none is, and moved only when asked', () => {
    expect(recordDefaultDeployment('https://other.invalid', { mycoHome })).toBe(false);
    expect(readDefaultDeployment(mycoHome)?.serverUrl).toBe(SERVER_URL);
    expect(recordDefaultDeployment('https://other.invalid', { mycoHome, replace: true })).toBe(true);
    expect(readDefaultDeployment(mycoHome)?.serverUrl).toBe('https://other.invalid');
  });

  it('is what a hook joins through: with none recorded, a hook in a repository with no connection does what it did before', async () => {
    fs.rmSync(path.join(mycoHome, 'member', 'default.json'));
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    await runHook('session-start', { session_id: 'sess-d', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-d'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(spawned).toEqual([]);
    expect(listPending({ mycoHome, now: Date.now() })).toEqual([]);
  });
});

describe('the join pass keeps to what was asked of it (#1595 review)', () => {
  const pass = (deadline = Date.now() + 60_000, fetch = rig.fetch) => joinPass(mycoHome, { fetch, spawn })(deadline, { force: false });
  const connected = (root: string): boolean => readRegistryEntry(root, mycoHome) !== null;
  const ask = (root: string, sessionId: string) =>
    runHook('user-prompt-submit', { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { fetch: rig.fetch, helperSpawn: spawn });
  const leave = (root: string) => runMemberCli(['leave', '--root', root], { mycoHome, cwd: root, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });

  it('leaves a repository left after a join alone: a request made before the join never joins it again', async () => {
    const joiners: Array<[string, (root: string) => Promise<unknown>]> = [
      ['myco member join', (root) => runMemberCli(['join', '--project', 'proj_1', '--root', root, '--no-agents', '--no-worker'], { mycoHome, fetch: rig.fetch, spawn, stdout: () => {}, stderr: () => {} })],
      ['myco member auto-join --root', (root) => join(['--root', root])],
    ];
    for (const [how, joinIt] of joiners) {
      const root = repository(path.join(base, 'Repos'), `left-${how.split(' ').pop()!.replace(/\W/g, '')}`, 'https://github.com/acme/widget.git');
      await ask(root, `sess-left-${how}`);
      expect({ how, requested: requested() }).toEqual({ how, requested: [root] });
      await joinIt(root);
      // Joined: the request is answered.
      expect({ how, answered: requested() }).toEqual({ how, answered: [] });
      // One that lands after the join anyway is dropped by the leave.
      requestJoin(root, rootKeyFor(root, mycoHome), SERVER_URL, mycoHome, Date.now());
      await leave(root);
      expect({ how, droppedByLeave: requested() }).toEqual({ how, droppedByLeave: [] });
      await pass();
      expect({ how, connected: connected(root), left: isLeft(rootKeyFor(root, mycoHome), mycoHome), requested: requested(), imports: listPendingImports(mycoHome).length })
        .toEqual({ how, connected: false, left: true, requested: [], imports: 0 });
    }
    // A request that reaches the pass anyway (written by an older build) is checked again, and dropped.
    const root = repository(path.join(base, 'Repos'), 'left-stale', 'https://github.com/acme/widget.git');
    await join(['--root', root]);
    await leave(root);
    requestJoin(root, rootKeyFor(root, mycoHome), SERVER_URL, mycoHome, Date.now());
    await pass();
    expect({ connected: connected(root), left: isLeft(rootKeyFor(root, mycoHome), mycoHome), requested: requested() }).toEqual({ connected: false, left: true, requested: [] });
    // No attempt joins it, by hand included, and none made over the repositories met before auto-join.
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'left' });
    recordMissingMembership(root, { mycoHome });
    fs.rmSync(path.join(autoJoinDir(mycoHome), 'sweep.json'));
    await pass();
    expect({ connected: connected(root), left: isLeft(rootKeyFor(root, mycoHome), mycoHome) }).toEqual({ connected: false, left: true });
  });

  it('answers a hook\'s request with an attempt made by hand, whatever it came to', async () => {
    const root = repository(path.join(base, 'Repos'), 'by-hand', null);
    await ask(root, 'sess-by-hand');
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'missed', reason: 'no_remote' });
    expect(requested()).toEqual([]);
  });

  it('does not clear a logout opt-out when settling a binding removed in the local phase', async () => {
    const root = repository(path.join(base, 'Repos'), 'homelab-settle', 'https://github.com/acme/widget.git');
    await join(['--root', root]);
    const held = readRegistryEntry(root, mycoHome)!;
    markLeft(rootKeyFor(root, mycoHome), mycoHome, Date.now(), { explicitJoinOnly: true });
    fs.rmSync(registryEntryPath(root, mycoHome));
    await expect(settleConnection(held, { mycoHome, now: Date.now, tell: false })).rejects.toThrow('connection changed');
    expect(isLeft(rootKeyFor(root, mycoHome), mycoHome)).toBe(true);
    expect(readRegistryEntry(root, mycoHome)).toBeNull();
  });

  it('does not commit an in-flight work join after personal logout opts the repository out', async () => {
    const root = repository(path.join(base, 'Repos'), 'homelab', 'https://github.com/acme/widget.git');
    const personal = 'https://personal.example';
    let resolves = 0;
    const racing: typeof rig.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(RESOLVE_PROJECT_PATH)) {
        resolves += 1;
        writeRegistryEntry({ version: 2, root, projectId: 'proj_personal', serverUrl: personal, token: 'personal-token', machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
        await logoutDeployment(personal, { mode: 'revoke' }, {
          mycoHome, fetch: async () => Response.json({ persisted: true }),
          runtime: { aliases: async (url) => [url], snapshot: () => ({ agents: [], workerUrls: [], runner: false }), removeWorkers: () => {}, reconcile: () => {} },
        });
      }
      return rig.fetch(input, init);
    };
    expect((await runAutoJoin(['--root', root], { mycoHome, fetch: racing, stdout: () => {}, stderr: () => {} }))[0]).toEqual({ root, result: 'left' });
    expect(resolves).toBe(1);
    expect(readRegistryEntry(root, mycoHome)).toBeNull();
    expect(isLeft(rootKeyFor(root, mycoHome), mycoHome)).toBe(true);
    expect(listPendingImports(mycoHome)).toEqual([]);
  });

  it('carries the sweep on where its deadline stopped it, trying no repository twice', async () => {
    const met = ['quiet-a', 'quiet-b'].map((name) => repository(path.join(base, 'Repos'), name, null));
    for (const root of met) recordMissingMembership(root, { mycoHome });
    fs.rmSync(path.join(autoJoinDir(mycoHome), 'sweep.json'));
    let resolves = 0;
    let late = false;
    const fetch: typeof rig.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(RESOLVE_PROJECT_PATH)) { resolves += 1; late = true; }
      return rig.fetch(input, init);
    };
    const deadline = Date.now() + 60_000;
    // The clock reaches the deadline once the first attempt has asked the Deployment.
    const first = await joinPass(mycoHome, { fetch, spawn, now: () => (late ? deadline : Date.now()) })(deadline, { force: false });
    expect({ resolves, more: first?.more, swept: sweepDone(mycoHome) }).toEqual({ resolves: 1, more: true, swept: false });
    await pass(Date.now() + 60_000, fetch);
    expect({ resolves, swept: sweepDone(mycoHome) }).toEqual({ resolves: 2, swept: true });
  });

  it('makes no second attempt for a hook that asked while an attempt was refused, and backs off once', async () => {
    const root = repository(path.join(base, 'Repos'), 'notes', null);
    await ask(root, 'sess-burst-0');
    let resolves = 0;
    const fetch: typeof rig.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(RESOLVE_PROJECT_PATH)) {
        resolves += 1;
        // A hook in the repository while the attempt is under way: the repository is still due as far as it can tell.
        await ask(root, `sess-burst-${resolves}`);
      }
      return rig.fetch(input, init);
    };
    await pass(Date.now() + 60_000, fetch);
    await pass(Date.now() + 60_000, fetch);
    expect({ resolves, repeats: readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)?.repeats, requested: requested() }).toEqual({ resolves: 1, repeats: 1, requested: [] });
  });

  it('joins a repository a hook asked about before a slow sweep, and leaves the sweep to the next pass at its deadline', async () => {
    const asked = repository(path.join(base, 'Repos'), 'asked', 'https://github.com/acme/asked.git');
    const met = ['met-a', 'met-b', 'met-c'].map((name) => repository(path.join(base, 'Repos'), name, `https://github.com/acme/${name}.git`));
    for (const root of met) recordMissingMembership(root, { mycoHome });
    fs.rmSync(path.join(autoJoinDir(mycoHome), 'sweep.json'));
    await ask(asked, 'sess-sweep');
    const slow: typeof rig.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(RESOLVE_PROJECT_PATH)) await Bun.sleep(150);
      return rig.fetch(input, init);
    };
    const first = await pass(Date.now() + 250, slow);
    expect({ asked: connected(asked), more: first?.more, swept: sweepDone(mycoHome), met: met.filter(connected).length < met.length })
      .toEqual({ asked: true, more: true, swept: false, met: true });
    await pass(Date.now() + 60_000, slow);
    expect({ swept: sweepDone(mycoHome), met: met.filter(connected).length }).toEqual({ swept: true, met: 3 });
  });

  it('joins every repository asked about before bringing any one\'s past sessions, which a later pass resumes', async () => {
    const history = repository(path.join(base, 'Repos'), 'history', 'https://github.com/acme/history.git');
    const next = repository(path.join(base, 'Repos'), 'next', 'https://github.com/acme/next.git');
    // A past session of the first repository, as Claude Code keeps it.
    const store = path.join(os.homedir(), '.claude', 'projects', `-${rootSlug(history)}`);
    fs.mkdirSync(store, { recursive: true });
    const sessionId = '00000000-0000-4000-8000-000000001595';
    const file = path.join(store, `${sessionId}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: history, message: { content: `past ${'x'.repeat(5000)}` }, timestamp: '2026-09-01T10:00:00Z' })}\n`);
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(file, old, old);
    try {
      await ask(history, 'sess-history');
      await ask(next, 'sess-next');
      let clock = Date.now();
      const deadline = clock + 60_000;
      const expiringPlan: typeof rig.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/import/plan')) clock = deadline;
        return rig.fetch(input, init);
      };
      const first = await joinPass(mycoHome, { fetch: expiringPlan, now: () => clock++, spawn })(deadline, { force: false });
      // Both joined; the first one's history stopped at the deadline, and the second's is still to come.
      expect({ history: connected(history), next: connected(next), more: first?.more, imports: listPendingImports(mycoHome).map((p) => p.root) })
        .toEqual({ history: true, next: true, more: true, imports: [history, next] });
      await pass();
      expect({ imports: listPendingImports(mycoHome), imported: (rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE session_id = ?`).get(sessionId) as { n: number }).n > 0 })
        .toEqual({ imports: [], imported: true });
    } finally {
      fs.rmSync(store, { recursive: true, force: true });
    }
  });

  it('delivers a pinned join request to its original membership after the default changes', async () => {
    const root = repository(path.join(base, 'Repos'), 'moved', 'https://github.com/acme/moved.git');
    await ask(root, 'sess-moved');
    const other = 'https://other-deployment.invalid';
    writeDeploymentMembership({ serverUrl: other, token: 'mt_other', tokenId: 'tok_other', memberId: 'mem_other', machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome });
    recordDefaultDeployment(other, { mycoHome, replace: true });
    const dialled: string[] = [];
    const fetch: typeof rig.fetch = async (input, init) => {
      dialled.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return rig.fetch(input, init);
    };
    await pass(Date.now() + 60_000, fetch);
    expect(dialled.length).toBeGreaterThan(0);
    expect(dialled.every((url) => url.startsWith(SERVER_URL))).toBe(true);
    expect(connected(root)).toBe(true);
    expect(requested()).toEqual([]);

    recordDefaultDeployment(SERVER_URL, { mycoHome, replace: true });
    await ask(root, 'sess-moved-2');
    expect(requested()).toEqual([]);
    fs.rmSync(defaultDeploymentPath(mycoHome));
    await pass(Date.now() + 60_000, fetch);
    expect(requested()).toEqual([]);
  });

  it('holds queued joins and imports when an existing binding is unavailable', async () => {
    const root = repository(path.join(base, 'Repos'), 'unreadable-binding', 'https://github.com/acme/widget.git');
    await ask(root, 'sess-unreadable');
    const other = 'https://other-deployment.invalid';
    writeRegistryEntry({ version: REGISTRY_VERSION, root, serverUrl: other, projectId: 'proj_1', token: 'B'.repeat(43), machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const file = registryEntryPath(root, mycoHome);
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, '{unavailable');
    queueImport({ root, rootKey: rootKeyFor(root, mycoHome), serverUrl: other, projectId: 'proj_1', at: Date.now() }, mycoHome);
    recordDefaultDeployment(other, { mycoHome, replace: true });
    let calls = 0;
    await pass(Date.now() + 60_000, async (input, init) => { calls++; return rig.fetch(input, init); });
    expect(calls).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe('{unavailable');
    expect(requested()).toEqual([root]);
    expect(listPendingImports(mycoHome)).toHaveLength(1);
    fs.writeFileSync(file, original);
    await pass(Date.now() + 60_000, async () => { throw new Error('offline'); });
    expect(readRegistryEntry(root, mycoHome)?.serverUrl).toBe(other);
    expect(listPending({ mycoHome, now: Date.now() }).some((pending) => pending.root === root)).toBe(true);
  });

  it('rechecks unavailable bindings before committing a remote join answer', async () => {
    const root = repository(path.join(base, 'Repos'), 'raced-binding', 'https://github.com/acme/widget.git');
    await ask(root, 'sess-race');
    const file = registryEntryPath(root, mycoHome);
    await pass(Date.now() + 60_000, async (input, init) => {
      const response = await rig.fetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === RESOLVE_PROJECT_PATH) fs.writeFileSync(file, '{unavailable');
      return response;
    });
    expect(fs.readFileSync(file, 'utf8')).toBe('{unavailable');
    expect(requested()).toEqual([root]);
    expect(listPending({ mycoHome, now: Date.now() }).some((pending) => pending.root === root)).toBe(true);
  });

  it('runs with the home its command line names as MYCO_HOME, whatever the environment it was started with', async () => {
    const elsewhere = tempMycoHome();
    let seen: string | undefined;
    await runHelperVerb(['--join', '--home', elsewhere], { keepStderr: true, lingerMs: 0, pass: async () => { seen = process.env.MYCO_HOME; } });
    expect({ seen, restored: process.env.MYCO_HOME }).toEqual({ seen: elsewhere, restored: mycoHome });
  });
});

describe('a join kick that cannot leave the hook\'s job (#1595 review)', () => {
  it('says the join waits for the next hook, and keeps the request for it', async () => {
    const root = repository(path.join(base, 'Repos'), 'contained', 'https://github.com/acme/contained.git');
    const contained: DetachedSpawn = () => ({ started: true, pid: process.pid, contained: true });
    await runHook('user-prompt-submit', { session_id: 'sess-contained', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { fetch: rig.fetch, helperSpawn: contained });
    const log = fs.readFileSync(helperLogPath(mycoHome), 'utf-8');
    expect({ waits: log.includes('the join waits for the next hook'), inline: log.includes('the caller ships inline'), requested: requested() })
      .toEqual({ waits: true, inline: false, requested: [root] });
    expect(kickHelper({ projectId: JOIN_BUCKET, serverUrl: 'https://s', mycoHome, spawn: contained })).toMatchObject({ contained: true });
  });
});

describe('a hook whose join cannot be asked for (#1595 review)', () => {
  it('still holds its own capture', async () => {
    const root = repository(path.join(base, 'Repos'), 'unwritable', 'https://github.com/acme/unwritable.git');
    // The requests folder cannot be made: a file stands where it would be.
    fs.mkdirSync(autoJoinDir(mycoHome), { recursive: true });
    fs.writeFileSync(path.join(autoJoinDir(mycoHome), 'requests'), '');
    const hook = await runHook('session-start', { session_id: 'sess-unwritable', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-unwritable'), cwd: root }, { fetch: rig.fetch, helperSpawn: spawn });
    // The capture is held, the helper still kicked, and the hook ends as any other.
    expect(() => requested()).toThrow('ENOTDIR');
    expect({ records: listPending({ mycoHome, now: Date.now() }).map((p) => p.records), kicked: spawned.map((k) => k.args.slice(-5)), stderr: hook.stderr })
      .toEqual({ records: [1], kicked: [joinKick()], stderr: '' });
  });
});
