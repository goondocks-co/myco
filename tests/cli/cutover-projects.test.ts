import { runCutover as executeCutoverPlan,planCutover } from '@myco/cli/cutover.js';
import { Database } from 'bun:sqlite';
import { afterEach,beforeEach,describe,expect,it,spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { LegacyLedger } from '@myco/member/legacy-ledger.js';
import { legacyMigrationState,readCutoverState } from '@myco/member/legacy-migration.js';
import { observeLegacyStrayHistory } from '@myco/member/legacy-strays.js';
import { deploymentKeyFor, registryEntryPath, writeRegistryEntry } from '@myco/member/registry.js';
import { routedSpoolDir } from '@myco/member/routing.js';
import { rootSlug } from '@myco/symbionts/transcript-attribution.js';
import { TEST_MACHINE_ID,type MemberRig } from '../member/helpers/server.js';

import { openCutoverProjects, PROJECT, readJson, SERVER, sha, writeJson, type Machine } from './cutover-machine.js';

describe('cutover project destinations and receipts', () => {
  let m: Machine;
  let personal: MemberRig;
  let homelab: string;
  let fetchBoth: MemberRig['fetch'];
  let projectsOn: (rig: MemberRig, table: string) => unknown[];
  let releaseHome: () => void;
  const PERSONAL = 'https://personal.invalid';
  const HOMELAB = 'proj_homelab';
  beforeEach(async () => { ({ m, personal, homelab, fetchBoth, projectsOn, release: releaseHome } = await openCutoverProjects()); });
  afterEach(() => releaseHome());

  it('dismisses earlier copies locally and raises them again when accepted history grows', async () => {
    const ledger = new LegacyLedger(m.mycoHome, SERVER, HOMELAB);
    ledger.append({ k: 'session', session: 'accepted-session' });
    const file = path.join(m.mycoHome, 'member', 'cutover.json');
    writeJson(file, { backups: {}, migrations: { [m.vault]: { digest: 'earlier', size: 1, mtimeMs: 1, projects: {
      [HOMELAB]: { destinations: { [deploymentKeyFor(SERVER)]: { serverUrl: SERVER, digest: 'earlier', size: 1, mtimeMs: 1,
        evidence: { kind: 'deployment', at: 1, machineId: TEST_MACHINE_ID, eventIds: ['accepted-event'], sporeIds: ['accepted-spore'] },
      } } },
    } } } });
    fs.chmodSync(file, 0o600);
    const proof = fs.readFileSync(file);
    const bytes = fs.readFileSync(ledger.file);
    const fetch: MemberRig['fetch'] = () => { throw new Error('Dismissal must not contact a Deployment'); };
    const dismissed = await m.run(['--dismiss-earlier-copies'], { fetch, agents: [], terminal: true });
    expect(dismissed).toMatchObject({ ok: true, err: [] });
    expect(dismissed.out.filter(line => line.startsWith('Dismissed'))).toEqual([expect.stringContaining(`homelab's history on ${SERVER}`)]);
    expect(fs.readFileSync(ledger.file)).toEqual(bytes);
    expect(fs.readFileSync(file)).toEqual(proof);
    const options = { homes: [m.legacyHome], homeDir: m.home };
    expect(observeLegacyStrayHistory(m.mycoHome, options)).toEqual([]);
    const preview = await m.run(['--dry-run', '--skip', PROJECT], { fetch: fetchBoth, agents: [] });
    expect(preview.ok).toBe(true);
    expect(preview.out.filter(line => line.includes('An earlier move also put'))).toEqual([]);
    ledger.append({ k: 'session', session: 'accepted-session' });
    expect(observeLegacyStrayHistory(m.mycoHome, options)).toEqual([]);
    ledger.append({ k: 'lineage', id: 'new-accepted-history' });
    expect(observeLegacyStrayHistory(m.mycoHome, options)).toHaveLength(1);
    expect(fs.readFileSync(file)).toEqual(proof);
  });

  it('refuses unreadable earlier-copy acknowledgements without overwriting them', async () => {
    const ledger = new LegacyLedger(m.mycoHome, SERVER, HOMELAB);
    ledger.append({ k: 'session', session: 'accepted-session' });
    const file = path.join(m.mycoHome, 'member', 'legacy-earlier-copies.json');
    fs.writeFileSync(file, '{', { mode: 0o600 });
    const bytes = fs.readFileSync(ledger.file);
    const result = await m.run(['--dismiss-earlier-copies'], { fetch: () => { throw new Error('No network calls'); }, agents: [] });
    expect(result.ok).toBe(false);
    expect(result.err.join('\n')).toContain('Earlier-copy acknowledgements could not be read');
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
    expect(fs.readFileSync(ledger.file)).toEqual(bytes);
  });

  it('refuses an unreadable binding at cutover without reporting its destination', async () => {
    new LegacyLedger(m.mycoHome, SERVER, HOMELAB).append({ k: 'spore', id: 'accepted-spore' });
    fs.writeFileSync(registryEntryPath(homelab, m.mycoHome), '{');
    const plan = planCutover(m.mycoHome, { legacyHomes: [m.legacyHome], homeDir: m.home }, { machineId: TEST_MACHINE_ID });
    expect(plan.blockers.join('\n')).toContain(`the binding at ${homelab} is unreadable`);
    expect(plan.strayHistory).toEqual([]);
    const result = await m.run(['--dry-run'], { fetch: fetchBoth, agents: [] });
    expect(result.ok).toBe(false);
    expect(result.err.join('\n')).toContain('memberships or Project routes could not all be read');
    expect(result.out.filter(line => line.includes('An earlier move also put'))).toEqual([]);
  });

  it('preserves skipped project spools byte for byte, and preserves the skip on retry', async () => {
    const spool = routedSpoolDir({ serverUrl: PERSONAL, projectId: HOMELAB }, m.mycoHome);
    fs.mkdirSync(spool, { recursive: true });
    fs.writeFileSync(path.join(spool, 'destination.json'), JSON.stringify({ serverUrl: PERSONAL, projectId: HOMELAB }), { mode: 0o600 });
    const file = path.join(spool, 'outbox.ndjson'); fs.writeFileSync(file, 'retained spool bytes');
    const before = sha(file);
    const first = await m.run(['--route', `${PROJECT}=${SERVER}`, '--skip', HOMELAB], { fetch: fetchBoth, agents: [] });
    expect(first.err).toEqual([]); expect(first.ok).toBe(true); expect(sha(file)).toBe(before);
    expect(personal.rows('events')).toBe(0);
    expect((await m.run([], { fetch: fetchBoth, agents: [] })).ok).toBe(true);
    expect(personal.rows('events')).toBe(0); expect(sha(file)).toBe(before);
    expect(readCutoverState(m.mycoHome).migrations![m.vault].projects[HOMELAB].destination).toMatchObject({ skip: true });
  });

  it('resumes after interruption between destinations without uploading the completed destination again', async () => {
    const stop = new AbortController();
    const interrupted: MemberRig['fetch'] = async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin === PERSONAL && new URL(req.url).pathname === '/events') stop.abort();
      return fetchBoth(req);
    };
    expect((await m.run([], { fetch: interrupted, signal: stop.signal, agents: [] })).ok).toBe(false);
    const state = readCutoverState(m.mycoHome);
    expect(state.migrations![m.vault].projects[PROJECT].vault?.state).toBe('complete');
    expect(state.migrations![m.vault].projects[HOMELAB].vault?.state).not.toBe('complete');
    let workUploads = 0;
    const resumed: MemberRig['fetch'] = (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin === SERVER && req.method === 'POST' && (new URL(req.url).pathname === '/events' || new URL(req.url).pathname.startsWith('/blobs/'))) workUploads += 1;
      return fetchBoth(req);
    };
    const result = await m.run([], { fetch: resumed, agents: [] });
    expect(result.err).toEqual([]); expect(result.ok).toBe(true); expect(workUploads).toBe(0);
    expect(projectsOn(personal, 'sessions')).toEqual([{ project_id: HOMELAB }]);
  });

  it('hands over project-local legacy registrations at skipped roots while keeping foreign entries and history', async () => {
    const legacyMcp = path.join(homelab, '.cursor', 'mcp.json');
    const foreignMcp = path.join(homelab, '.codex', 'config.toml');
    writeJson(legacyMcp, { mcpServers: { myco: { command: `${m.legacyHome}/bin/myco`, args: ['mcp'] }, mine: { command: 'mine' } } });
    fs.mkdirSync(path.dirname(foreignMcp), { recursive: true });
    fs.writeFileSync(foreignMcp, '[mcp_servers.myco]\ncommand = "/foreign/bin/myco"\nargs = ["mcp"]\n');
    const foreignBefore = sha(foreignMcp), vaultBefore = sha(m.vault), legacyBefore = sha(legacyMcp);
    const preview = await m.run(['--skip', PROJECT, '--skip', HOMELAB, '--dry-run'], { agents: [] });
    expect(preview.err).toEqual([]); expect(preview.ok).toBe(true);
    expect(preview.out.join('\n')).toContain(legacyMcp);
    expect(sha(legacyMcp)).toBe(legacyBefore);
    const result = await m.run(['--skip', PROJECT, '--skip', HOMELAB], { agents: [] });
    expect(result.err).toEqual([]); expect(result.ok).toBe(true);
    expect(readJson(legacyMcp)).toEqual({ mcpServers: { mine: { command: 'mine' } } });
    expect(sha(foreignMcp)).toBe(foreignBefore); expect(sha(m.vault)).toBe(vaultBefore);
    expect(legacyMigrationState(m.mycoHome).state).toBe('moved');
    expect(projectsOn(m.rig, 'sessions')).toEqual([]); expect(projectsOn(personal, 'sessions')).toEqual([]);
  });

  it('refuses a repository rebound after the preview before any request or cutover record', async () => {
    const binding = { version: 2 as const, root: m.root, projectId: PROJECT, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 };
    writeRegistryEntry({ ...binding, serverUrl: SERVER, token: m.rig.token }, { mycoHome: m.mycoHome });
    let requests = 0;
    const errors: string[] = [];
    const deps = { fetch: ((input, init) => { requests += 1; return fetchBoth(input, init); }) as MemberRig['fetch'],
      agents: () => [], unitDirs: [], machineId: TEST_MACHINE_ID, stopDaemon: async () => 'none' as const,
      stdout: () => {}, stderr: (line: string) => errors.push(line) };
    const plan = planCutover(m.mycoHome, { homeDir: m.home }, deps);
    expect(plan.blockers).toEqual([]);
    expect(plan.projects.find(p => p.projectId === PROJECT)?.destination).toEqual({ kind: 'destination', serverUrl: SERVER });
    writeRegistryEntry({ ...binding, serverUrl: PERSONAL, token: personal.token }, { mycoHome: m.mycoHome });
    expect((await executeCutoverPlan(plan, deps)).ok).toBe(false);
    expect(errors.join('\n')).toContain('changed after the preview');
    expect(requests).toBe(0);
    expect(fs.existsSync(path.join(m.mycoHome, 'member', 'cutover.json'))).toBe(false);
  });

  it('refuses a real vault write across the copy before uploading anything', async () => {
    let copying = false;
    let reads = 0;
    const original = fs.statSync;
    const stat = spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: fs.StatOptions) => {
      const args = [file, options];
      if (copying && String(args[0]) === m.vault && ++reads === 2) {
        const db = new Database(m.vault);
        try { db.run("UPDATE spores SET content='write during copy' WHERE id='gotcha-1'"); } finally { db.close(); }
      }
      return Reflect.apply(original, fs, args);
    }) as typeof fs.statSync);
    const errors: string[] = [];
    try {
      const deps = { fetch: fetchBoth, agents: () => [], unitDirs: [], machineId: TEST_MACHINE_ID,
        stopDaemon: async () => 'none' as const, stderr: (line: string) => errors.push(line),
        stdout: (line: string) => { if (line.startsWith('7. ')) copying = true; } };
      const plan = planCutover(m.mycoHome, { homeDir: m.home }, deps);
      expect((await executeCutoverPlan(plan, deps)).ok).toBe(false);
      expect(errors.join('\n')).toContain('changed while it was copied');
      expect(m.rig.rows('events')).toBe(0); expect(personal.rows('events')).toBe(0);
    } finally { stat.mockRestore(); }
  });

  it('refuses a deleted transcript directory claimed by work and personal records', async () => {
    writeRegistryEntry({ version: 2, root: m.root, projectId: PROJECT, serverUrl: SERVER, token: m.rig.token, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome: m.mycoHome });
    const gone = path.join(m.home, 'deleted-ambiguous');
    for (const root of [m.root, homelab]) {
      const record = path.join(root, '.git', 'worktrees', 'claim');
      fs.mkdirSync(record, { recursive: true });
      fs.writeFileSync(path.join(record, 'gitdir'), `${gone}/.git\n`);
      fs.writeFileSync(path.join(record, 'commondir'), '../..\n');
    }
    const id = '00000000-0000-4000-8000-000000000004';
    const transcript = path.join(m.home, '.claude', 'projects', `-${rootSlug(gone)}`, `${id}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: gone, sessionId: id, message: { content: 'ambiguous transcript' }, timestamp: '2026-08-01T10:00:00Z' })}\n`);
    const old = new Date(Date.now() - 3 * 60 * 60_000); fs.utimesSync(transcript, old, old);
    const result = await m.run(['--import-transcripts'], { fetch: fetchBoth, agents: [] });
    expect(result.err).toEqual([]); expect(result.ok).toBe(true);
    expect(result.out.join('\n')).toContain(gone);
    for (const server of [m.rig, personal]) expect(server.env.sqlite.query('SELECT session_id FROM sessions WHERE session_id=?').all(id)).toEqual([]);
  });

  it('imports mapped transcripts from an absent checkout into its connected replacement', async () => {
    const replacement = path.join(m.home, 'Repos', 'replacement');
    fs.mkdirSync(replacement, { recursive: true }); execFileSync('git', ['init', '-q', replacement]);
    writeRegistryEntry({ version: 2, root: replacement, projectId: PROJECT, serverUrl: SERVER, token: m.rig.token, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome: m.mycoHome });
    fs.rmSync(m.root, { recursive: true });
    const id = '00000000-0000-4000-8000-000000000003';
    const transcript = path.join(m.home, '.claude', 'projects', `-${rootSlug(m.root)}`, `${id}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: m.root, sessionId: id, message: { content: 'retained mapped transcript' }, timestamp: '2026-08-01T10:00:00Z' })}\n`);
    const old = new Date(Date.now() - 3 * 60 * 60_000); fs.utimesSync(transcript, old, old);
    const first = await m.run(['--route', `${PROJECT}=${SERVER}`], { fetch: fetchBoth, agents: [] });
    expect(first.ok).toBe(true);
    expect(m.rig.env.sqlite.query('SELECT session_id FROM transcripts').all()).toEqual([]);
    expect(first.out.join('\n')).toContain('Importing earlier agent transcripts is optional');
    expect(m.rig.env.sqlite.query('SELECT session_id FROM sessions WHERE session_id=?').all(id)).toEqual([]);
    const result = await m.run(['--import-transcripts', '--map', `${m.root}=${replacement}`, '--route', `${PROJECT}=${SERVER}`], { fetch: fetchBoth, agents: [] });
    expect(result.err).toEqual([]); expect(result.ok).toBe(true);
    expect(result.out.join('\n')).toContain('Optional import requested: earlier agent transcripts');
    expect(m.rig.env.sqlite.query('SELECT session_id FROM sessions WHERE session_id=?').all(id)).toEqual([{ session_id: id }]);
    expect(readCutoverState(m.mycoHome).migrations![m.vault].projects[PROJECT].transcripts?.state).toBe('complete');
  });

  it('refuses new project destinations that appear during handover before uploading anything', async () => {
    const result = await m.run([], { fetch: fetchBoth, agents: [], stopDaemon: async () => {
      const db = new Database(m.vault);
      try { db.run("UPDATE spores SET project_id='proj_new' WHERE id='gotcha-1'"); db.run('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
      return 'stopped';
    } });
    expect(result.ok).toBe(false); expect(result.err.join('\n')).toContain('projects or folders changed during handover');
    expect(m.rig.rows('events')).toBe(0); expect(personal.rows('events')).toBe(0);
  });

  it('requires an explicit disposition when the old folder now belongs to another Project', () => {
    writeRegistryEntry({ version: 2, root: m.root, projectId: 'proj_unrelated', serverUrl: PERSONAL, token: personal.token, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome: m.mycoHome });
    expect(planCutover(m.mycoHome, { homeDir: m.home }).blockers.join('\n')).toContain(`--route ${PROJECT}=<url> or --skip ${PROJECT}`);
    const explicit = planCutover(m.mycoHome, { homeDir: m.home, routes: new Map([[PROJECT, SERVER]]) });
    expect(explicit.blockers).toEqual([]);
    expect(explicit.projects.find((p) => p.projectId === PROJECT)?.destination).toEqual({ kind: 'destination', serverUrl: SERVER });
  });
});
