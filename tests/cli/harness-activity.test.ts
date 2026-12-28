import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { SymbiontManifest } from '@myco/symbionts/manifest-schema.js';
import { Database } from 'bun:sqlite';
import { loadManifests } from '@myco/symbionts/detect.js';
import { expandHome } from '@myco/paths/home.js';
import { harnessRanAt, reportHarnesses, keepCurrent } from '@myco/cli/member-keep-current.js';
import { WorkerSessionEvidence } from '@myco/symbionts/worker-session-evidence.js';
import { withWorkerActivity } from '@myco/runner/drivers/worker-activity.js';
import { provisionGlobally } from '@myco/cli/member.js';
import { attentionWords } from '../../packages/myco-server/ui/src/features/today/words.js';
import { HARNESS_DEPLOYMENT_ACTIVITY_FEATURE, HARNESS_HEALTH_FEATURE } from '@goondocks/myco-shared/harness-health';
import { REGISTRY_VERSION, writeRegistryEntry } from '@myco/member/registry.js';
import { updateSessionState } from '@myco/member/session-state.js';
import { updateProjectContext } from '@myco/member/context-cache.js';
import { spoolDirFor, MemberSpool } from '@myco/member/spool.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { memberRig } from '../member/helpers/server.js';

const USER = '11111111-1111-1111-1111-111111111111';
const WORKER = '22222222-2222-2222-2222-222222222222';
const NOW = Date.now();
const OLD = NOW - 2 * 24 * 60 * 60_000;
const RECENT = NOW - 60 * 60_000;
let home: string;
let mycoHome: string;
const keys = ['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'MYCO_HOME', 'PATH', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'] as const;
const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-activity-'));
  mycoHome = path.join(home, 'myco');
  process.env.HOME = home;
  process.env.CODEX_HOME = path.join(home, '.codex');
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  process.env.MYCO_HOME = mycoHome;
  for (const key of ['XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) delete process.env[key];
});
afterEach(() => {
  for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  fs.rmSync(home, { recursive: true, force: true });
});

function touch(file: string, at: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'private session contents');
  fs.utimesSync(file, at / 1000, at / 1000);
}

function recordLocations(manifest: SymbiontManifest): string[] {
  if (manifest.name === 'cline') return manifest.health!.activityLocations.map((source) => source.path);
  expect(manifest.health!.activityLocations).toEqual([{ kind: 'file', path: '@transcripts' }]);
  const discovery = manifest.capture!.transcriptDiscovery!;
  return discovery.roots.flatMap((root) => discovery.patterns.map((pattern) => path.join(root, pattern)));
}

function recordPath(location: string, id: string): string {
  return expandHome(location).replaceAll('{sessionId}', id).replaceAll('rollout-*', 'rollout-2026-10-04').replaceAll('*_', '2026-10-04_').replaceAll('*', 'project');
}

function opencodeManifest(): SymbiontManifest { return loadManifests().find((m) => m.name === 'opencode')!; }

function opencodeFile(): string {
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local/share'), 'opencode/opencode.db');
}

function sessionStore(): Database {
  const file = opencodeFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.run('PRAGMA foreign_keys = OFF');
  db.run(fs.readFileSync(new URL('../fixtures/opencode/session-schema.sql', import.meta.url), 'utf8'));
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA user_version = 1');
  return db;
}

function session(db: Database, id: string, at: number): void {
  db.run(`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, 'fixture', 'fixture', '/fixture', 'private title', '1.18.21', ?, ?)
    ON CONFLICT(id) DO UPDATE SET time_updated = excluded.time_updated`, [id, at, at]);
}

it('all ten manifests count session records and exclude worker identities without reading session contents', async () => {
  const manifests = loadManifests();
  expect(manifests).toHaveLength(10);
  for (const manifest of manifests) {
    expect(manifest.health?.activityLocations.length).toBeGreaterThan(0);
    if (manifest.name === 'opencode') {
      const db = sessionStore();
      try {
        session(db, USER, RECENT);
        session(db, WORKER, NOW);
        new WorkerSessionEvidence(mycoHome).record('opencode', WORKER);
        expect(harnessRanAt(manifest, mycoHome)).toBe(RECENT);
        session(db, USER, NOW + 1);
        expect(harnessRanAt(manifest, mycoHome)).toBe(NOW + 1);
      } finally { db.close(); }
      continue;
    }
    for (const location of recordLocations(manifest)) {
      expect(location).toContain('{sessionId}');
      const user = recordPath(location, USER);
      const worker = recordPath(location, WORKER);
      touch(user, RECENT);
      touch(worker, NOW);
      const driver = withWorkerActivity({ id: manifest.name, launch: () => ({ program: { command: 'unused' }, env: {}, omitInherited: [] }), async *run() {
        yield { kind: 'started' as const, harness: manifest.name, sessionId: WORKER };
        throw new Error('worker crashed');
      } });
      const run = driver.run({ scratchDir: home, mcpConfigPath: '', credentialEnv: {}, prompt: '' }, new AbortController().signal)[Symbol.asyncIterator]();
      await run.next();
      expect(new WorkerSessionEvidence(mycoHome).has(manifest.name, WORKER)).toBe(true);
      await expect(run.next()).rejects.toThrow('worker crashed');
      const read = spyOn(fs, 'readFileSync');
      try {
        expect(harnessRanAt(manifest, mycoHome)).toBe(RECENT);
        expect(read.mock.calls.some(([target]) => target === user || target === worker)).toBe(false);
      } finally { read.mockRestore(); }
      touch(user, NOW + 1);
      expect(harnessRanAt(manifest, mycoHome)).toBe(NOW + 1);
      fs.unlinkSync(user);
      expect(harnessRanAt(manifest, mycoHome)).toBeUndefined();
    }
  }
});

it('a worker child session is excluded with its root; only interactive root sessions establish activity', () => {
  const db = sessionStore();
  try {
    session(db, USER, RECENT);
    session(db, WORKER, NOW);
    session(db, 'worker-child', NOW + 1);
    db.run('UPDATE session SET parent_id = ? WHERE id = ?', [WORKER, 'worker-child']);
    new WorkerSessionEvidence(mycoHome).record('opencode', WORKER);
    expect(harnessRanAt(opencodeManifest(), mycoHome)).toBe(RECENT);
  } finally { db.close(); }
});

it('read-only WAL activity never creates a missing shared-memory index', () => {
  const db = sessionStore();
  session(db, USER, RECENT);
  db.close();
  const dir = path.dirname(opencodeFile());
  const before = fs.readdirSync(dir);
  expect(before).not.toContain('opencode.db-shm');
  expect(() => harnessRanAt(opencodeManifest(), mycoHome)).toThrow();
  expect(fs.readdirSync(dir)).toEqual(before);
});

it('a worker row created before the harness returns its identity cannot be reported as user activity', async () => {
  const db = sessionStore();
  let resume: (() => void) | undefined;
  let opened: (() => void) | undefined;
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  const identity = new Promise<void>((resolve) => { resume = resolve; });
  const driver = withWorkerActivity({ id: 'opencode', launch: () => ({ program: { command: 'unused' }, env: {}, omitInherited: [] }), async *run() {
    session(db, WORKER, NOW);
    opened?.();
    await identity;
    yield { kind: 'started' as const, harness: 'opencode', sessionId: WORKER };
  } });
  const run = driver.run({ scratchDir: home, mcpConfigPath: '', credentialEnv: {}, prompt: '' }, new AbortController().signal)[Symbol.asyncIterator]();
  const started = run.next();
  await opening;
  try {
    expect(() => harnessRanAt(opencodeManifest(), mycoHome)).toThrow('Worker session identity');
    resume?.();
    await started;
    expect(harnessRanAt(opencodeManifest(), mycoHome)).toBeUndefined();
    session(db, USER, NOW);
    expect(harnessRanAt(opencodeManifest(), mycoHome)).toBe(NOW);
  } finally { resume?.(); await run.return?.(); db.close(); }
});

it('a worker admission beginning during the scan invalidates the activity snapshot even after it finishes', () => {
  const db = sessionStore();
  const ledger = new WorkerSessionEvidence(mycoHome);
  const source = opencodeManifest().health!.activityLocations[0]!;
  if (source.kind !== 'sqlite') throw new Error('SQLite source required');
  const query = Database.prototype.query;
  let inserted = false;
  const read = spyOn(Database.prototype, 'query').mockImplementation(function (this: Database, sql: string) {
    if (sql === source.query && !inserted) {
      inserted = true;
      const release = ledger.begin('opencode');
      session(db, WORKER, NOW);
      ledger.record('opencode', WORKER);
      release();
    }
    return query.call(this, sql);
  } as typeof query);
  try { expect(() => harnessRanAt(opencodeManifest(), mycoHome)).toThrow('changed during activity inspection'); } finally { read.mockRestore(); db.close(); }
});

it('the SQLite connection refuses mutations even from an invalid source query', () => {
  const db = sessionStore();
  session(db, USER, RECENT);
  const manifest = opencodeManifest();
  const source = manifest.health!.activityLocations[0]!;
  expect(source.kind).toBe('sqlite');
  const invalid = { ...manifest, health: { ...manifest.health!, activityLocations: [{ ...source, query: 'UPDATE session SET time_updated = ? RETURNING id, time_updated AS ran_at' }] } };
  try {
    expect(() => harnessRanAt(invalid, mycoHome)).toThrow();
    expect(harnessRanAt(manifest, mycoHome)).toBe(RECENT);
  } finally { db.close(); }
});

it('worker records and model-listing database writes stay quiet through the real report route; a routed user session continuing without capture warns', async () => {
  const rig = await memberRig();
  rig.env.sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('machine_1', 'mem_machine_1', ?)`, [NOW]);
  rig.env.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, last_live_received_at)
    VALUES ('proj_1', 'captured', 'machine_1', 'mt_test', ?, ?, 'opencode', ?)`, [OLD, OLD, OLD]);
  const entry = { version: REGISTRY_VERSION, projectId: 'proj_1', root: home, serverUrl: 'https://myco.example', token: rig.token, machineId: 'machine_1', joinedAt: 1, updatedAt: 1 };
  writeRegistryEntry(entry, { mycoHome });
  const spool = new MemberSpool(entry, { mycoHome });
  updateSessionState(spool.dir, USER, state => { state.agent = 'opencode'; });
  updateProjectContext(spoolDirFor({ projectId: entry.projectId, serverUrl: 'https://myco.example' }, mycoHome), mycoHome, (cache) => { cache.features = [HARNESS_HEALTH_FEATURE, HARNESS_DEPLOYMENT_ACTIVITY_FEATURE]; });
  const manifest = loadManifests().find((m) => m.name === 'opencode')!;
  const db = sessionStore();
  session(db, WORKER, NOW);
  new WorkerSessionEvidence(mycoHome).record('opencode', WORKER);
  db.run('PRAGMA user_version = 1');
  const report = async () => {
    const ranAt = harnessRanAt(manifest, mycoHome);
    await reportHarnesses({ serverUrl: entry.serverUrl, ready: ['OpenCode'], harnesses: [{ id: 'opencode', provisioned: true, state: 'ready', ...(ranAt === undefined ? {} : { ranAt }) }] }, mycoHome, Date.now() + 30_000, { entry, fetch: rig.fetch });
    return (await readAttention(rig.env.serverEnv, NOW)).items.filter((item) => item.kind === 'harness_capture_silent');
  };
  expect(await report()).toEqual([]);
  session(db, USER, NOW);
  expect(await report()).toContainEqual(expect.objectContaining({ kind: 'harness_capture_silent', harness: 'opencode' }));
  db.close();
});

it('unreadable OpenCode activity reaches Health as cannot tell, and recovery restores the silence gate', async () => {
  const rig = await memberRig();
  rig.env.sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('machine_1', 'mem_machine_1', ?)`, [NOW]);
  rig.env.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, last_live_received_at)
    VALUES ('proj_1', 'captured', 'machine_1', 'mt_test', ?, ?, 'opencode', ?)`, [OLD, OLD, OLD]);
  const entry = { version: REGISTRY_VERSION, projectId: 'proj_1', root: home, serverUrl: 'https://myco.example', token: rig.token, machineId: 'machine_1', joinedAt: 1, updatedAt: 1 };
  writeRegistryEntry(entry, { mycoHome });
  const spool = new MemberSpool(entry, { mycoHome });
  updateSessionState(spool.dir, USER, state => { state.agent = 'opencode'; });
  updateProjectContext(spoolDirFor({ projectId: entry.projectId, serverUrl: 'https://myco.example' }, mycoHome), mycoHome, (cache) => { cache.features = [HARNESS_HEALTH_FEATURE, HARNESS_DEPLOYMENT_ACTIVITY_FEATURE]; });
  provisionGlobally('opencode', null, mycoHome, { serverUrl: entry.serverUrl });
  const result = keepCurrent(mycoHome, { binaryFound: () => true })!;
  expect(result.harnesses).toContainEqual(expect.objectContaining({ id: 'opencode', state: 'repair_failed', action: "Can't tell whether OpenCode ran for this Deployment; run myco doctor to check session access and capture routing" }));
  await reportHarnesses(result, mycoHome, Date.now() + 30_000, { entry, fetch: rig.fetch });
  const health = await readAttention(rig.env.serverEnv, NOW);
  const item = health.items.find((item) => item.kind === 'harness_needs_repair' && item.harness === 'opencode')!;
  expect(attentionWords(item, NOW, () => null).detail).toContain("Can't tell whether OpenCode ran");
  expect(health.items.some((item) => item.kind === 'harness_capture_silent')).toBe(false);
  const db = sessionStore();
  try {
    session(db, USER, NOW);
    const recovered = keepCurrent(mycoHome, { binaryFound: () => true })!;
    expect(recovered.harnesses).toContainEqual(expect.objectContaining({ id: 'opencode', state: 'ready', ranAt: NOW }));
    await reportHarnesses(recovered, mycoHome, Date.now() + 30_000, { entry, fetch: rig.fetch });
    expect((await readAttention(rig.env.serverEnv, NOW)).items).toContainEqual(expect.objectContaining({ kind: 'harness_capture_silent', harness: 'opencode' }));
  } finally { db.close(); }
});
