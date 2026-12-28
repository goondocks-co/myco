/**
 * Importing a Myco 1.4 vault into a Deployment, against the real worker.
 *
 * The properties this is judged by:
 *
 *   - every vault session lands once, under the id its harness names, whether
 *     the vault stored that id, a hashed id with the transcript's path, the
 *     transcript's whole file name, or another harness's path; an unresolved
 *     row keeps its stored id;
 *   - its prompts come from exactly one source, decided once: the transcript
 *     where one is on disk or already held, the vault only where neither is;
 *   - its 1.4 title and summary land, and never over a title an administrator
 *     set; a session live capture already recorded keeps its facts and end;
 *   - spores keep their ids, status and time; their history keeps its time,
 *     and replaying it changes nothing;
 *   - a session a person deleted in 1.4 is left out of the vault import and of
 *     every transcript import after it; a session 1.4 retired for its own
 *     reasons is only left out of the vault import;
 *   - a session whose prompts came from the vault takes no transcript, on any
 *     machine, because the Deployment records it;
 *   - a refusal is reported, never counted as delivered;
 *   - running it again changes nothing, and sends nothing a Deployment refuses
 *     or retries.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runLegacyImport } from '@myco/member/legacy-import.js';
import { importUntilSettled, SERVER_FAULT_RETRIES } from '@myco/member/import.js';
import { MemberSpool } from '@myco/member/spool.js';
import { sessionStartEvent } from '@myco/member/envelope.js';
import { readDeploymentMembership, writeDeploymentMembership, writeRegistryEntry, REGISTRY_VERSION } from '@myco/member/registry.js';
import { rootSlug } from '@myco/symbionts/transcript-attribution.js';
import { tempMycoHome, TEST_MACHINE_ID, type MemberRig } from './helpers/server.js';
import { legacyImportComplete, legacyReportLines } from '@myco/cli/import.js';
import { CODEX_ROLLOUT, fixture, line, NOW_S, openVault, PROJECT, SERVER, SESSION_DELETED, SESSION_LIVE, SESSION_ON_DISK, SESSION_PRUNED, tempMycoHomeWithMembership, UUID, watchedFetch, type Fixture } from './legacy-import-fixture.js';

describe('importing a 1.4 vault', () => {
  let f: Fixture;
  beforeEach(async () => { f = await fixture(); });
  afterEach(() => f.cleanup());

  it('changes nothing when run again, from this machine and from one that kept no record of the first run', async () => {
    await f.run();
    const first = f.snapshot();
    for (const mycoHome of [f.mycoHome, tempMycoHome()]) {
      if (mycoHome !== f.mycoHome) writeDeploymentMembership({ serverUrl: SERVER, token: f.rig.token, tokenId: f.rig.tokenId, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome });
      const watched = watchedFetch(f.rig.fetch);
      const again = await f.run({ fetch: watched.fetch, mycoHome });
      const project = again.projects[0];
      expect({ endedBy: project.endedBy, refusals: project.refusals, failures: project.failures }).toEqual({ endedBy: undefined, refusals: [], failures: [] });
      expect(watched.bad).toEqual([]);
      expect(project.spores.duplicate).toBe(6);
      expect(project.lineage.duplicate).toBe(2);
      expect(f.snapshot()).toEqual(first);
    }
  });

  it('never takes a transcript for a session whose prompts came from the vault, on a machine with no record of it', async () => {
    const first = await f.run();
    const claudeDir = path.join(f.home, '.claude', 'projects', `-${rootSlug(f.root)}`);
    const file = path.join(claudeDir, `${SESSION_PRUNED}.jsonl`);
    fs.writeFileSync(file, line({ type: 'user', cwd: f.root, sessionId: SESSION_PRUNED, promptId: UUID(901), message: { content: `pruned prompt one ${'x'.repeat(5000)}` }, timestamp: '2026-08-01T10:00:00Z' }));
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    fs.utimesSync(file, old, old);
    // The vault import on a fresh machine keeps the vault as the source.
    const freshVault = tempMycoHome();
    writeDeploymentMembership({ serverUrl: SERVER, token: f.rig.token, tokenId: f.rig.tokenId, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome: freshVault });
    const again = await f.run({ mycoHome: freshVault });
    expect(again.projects[0].sessions.fromVault).toBe(first.projects[0].sessions.fromVault);
    // A transcript import on a fresh machine is refused it.
    const freshTranscripts = tempMycoHome();
    writeRegistryEntry({
      version: REGISTRY_VERSION, projectId: PROJECT, serverUrl: SERVER, token: f.rig.token, tokenId: f.rig.tokenId,
      root: f.root, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now(),
    }, { mycoHome: freshTranscripts });
    const report = await importUntilSettled({ serverUrl: SERVER, windowDays: 3650, maxPerAgent: 1000 }, { fetch: f.rig.fetch, mycoHome: freshTranscripts, machineId: TEST_MACHINE_ID, sleep: async () => {} });
    expect(report.projects[0].agents.find((a) => a.agent === 'claude-code')?.skipped.vault_sourced).toBeGreaterThanOrEqual(1);
    expect(f.rig.env.sqlite.query(`SELECT 1 FROM transcripts WHERE session_id = ?`).all(SESSION_PRUNED)).toEqual([]);
  });

  it('refuses a Deployment that cannot say what it holds, before sending any session', async () => {
    const eventsBefore = f.rig.rows('events');
    const olderServer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const res = await f.rig.fetch(input, init);
      if (!new URL(new Request(input, init).url).pathname.endsWith('/import/plan')) return res;
      const body = await res.json() as Record<string, unknown>;
      delete body.sessions;
      return Response.json(body, { headers: res.headers });
    };
    const report = await f.run({ fetch: olderServer });
    expect(report.refused).toContain('update the Deployment');
    expect(f.rig.rows('events')).toBe(eventsBefore);
  });

  it('asks and sends nothing of a session another person captured on this machine, though they imported it already', async () => {
    const as = (memberId: string) => writeDeploymentMembership({ ...readDeploymentMembership(SERVER, f.mycoHome)!, memberId }, { mycoHome: f.mycoHome });
    const spool = new MemberSpool({ serverUrl: SERVER, projectId: PROJECT }, { mycoHome: f.mycoHome });
    as('mem_first');
    new LegacyLedger(f.mycoHome, SERVER, PROJECT).append({ k: 'reconciled', version: LEGACY_RECONCILIATION_VERSION }, { k: 'session', session: SESSION_PRUNED });
    for (const sessionId of [SESSION_ON_DISK, SESSION_PRUNED]) spool.captureAs({ memberId: 'mem_first' }).append(sessionId, sessionStartEvent({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId) }, { startedAt: 1, originPath: f.root }));
    as('mem_second');
    const sent: string[] = [];
    const report = await f.run({ fetch: async (input, init) => { const request = new Request(input, init); sent.push(await request.clone().text()); return f.rig.fetch(request); } });
    expect(sent.length).toBeGreaterThan(3);
    expect(sent.filter((body) => body.includes(SESSION_ON_DISK) || body.includes(SESSION_PRUNED))).toEqual([]);
    expect(report.projects[0]).toMatchObject({ anotherMember: 2 });
    expect(legacyReportLines(report, false).join('\n')).toContain('2 sessions were captured by another person who uses this computer and left for them to send');
    expect(legacyImportComplete(report)).toBe(false);
    as('mem_first');
    expect((await f.run()).projects[0]).toMatchObject({ anotherMember: 0 });
  });

  it('gives up on a step the Deployment keeps failing, records it, and finishes the rest', async () => {
    let failed = 0;
    const faulty = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === '/spores/save' && (await req.clone().text()).includes('"gotcha-part"')) { failed += 1; return new Response('boom', { status: 500 }); }
      return f.rig.fetch(req);
    };
    const report = await f.run({ fetch: faulty });
    expect(failed).toBe(SERVER_FAULT_RETRIES + 1);
    expect(report.projects[0].endedBy).toBeUndefined();
    expect(report.projects[0].failures).toEqual(['spore gotcha-part: the Deployment kept failing (500)']);
    expect(f.rig.rows('spores')).toBe(5);
    // A later run sends what failed.
    await f.run();
    expect(f.rig.rows('spores')).toBe(6);
  });

  it('reports a session deleted in 1.4 that a transcript import already brought, and fails until the owner deletes it', async () => {
    // Joining imports this machine's transcripts before any vault is named.
    f.bind(f.mycoHome);
    await importUntilSettled({ serverUrl: SERVER, windowDays: 3650, maxPerAgent: 1000 }, { fetch: f.rig.fetch, mycoHome: f.mycoHome, machineId: TEST_MACHINE_ID, sleep: async () => {} });
    expect(f.rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM transcripts WHERE session_id = ?`).get(SESSION_DELETED)).toEqual({ n: 1 });

    const report = await f.run();
    expect(report.projects[0].deletedButHeld).toEqual([SESSION_DELETED]);
    expect(report.projects[0].sessions.deleted).toBe(1);
    expect(legacyImportComplete(report)).toBe(false);

    const { ok, out } = await f.cli();
    expect(ok).toBe(false);
    const said = out.join('\n');
    expect(said).toContain(`1 session deleted in 1.4 is already on the Deployment; delete from the dashboard: ${SESSION_DELETED}`);
    expect(said).toContain('  1 session deleted in 1.4 was left out, from the vault and from your agents\' transcripts');
  });

  it('leaves a session whose transcript is cut as it is taken unfinished, until a run brings the transcript', async () => {
    const file = path.join(f.home, '.claude', 'projects', `-${rootSlug(f.root)}`, `${SESSION_ON_DISK}.jsonl`);
    const whole = fs.readFileSync(file), old = fs.statSync(file).mtime;
    const run = async (fetch?: MemberRig['fetch']) => {
      const { sessions: { transcriptsShipped, transcriptsHeld }, failures, stillWriting } = (await f.run({ fetch })).projects[0];
      const held = f.rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM transcripts WHERE session_id = ?`).get(SESSION_ON_DISK) as { n: number };
      return { transcriptsShipped, transcriptsHeld, failed: failures.filter((failure: string) => failure.includes(SESSION_ON_DISK)), waits: stillWriting.includes(SESSION_ON_DISK), held: held.n };
    };
    const cut = await run(async (input, init) => {
      const answer = await f.rig.fetch(input, init);
      if (String(init?.body).includes('"candidates":[{') && String(init?.body).includes(SESSION_ON_DISK)) fs.truncateSync(file, 0);
      return answer;
    });
    const why = `session ${SESSION_ON_DISK}: its transcript was cut or emptied before it was all sent`;
    expect(cut).toMatchObject({ failed: [why], held: 0 });
    // Still empty, then written again a moment ago, it stays unfinished; nothing of it comes from the vault instead.
    fs.utimesSync(file, old, old);
    expect(await run()).toEqual({ transcriptsShipped: 0, transcriptsHeld: 0, failed: [why], waits: false, held: 0 });
    fs.writeFileSync(file, whole);
    expect(await run()).toEqual({ transcriptsShipped: 0, transcriptsHeld: 0, failed: [], waits: true, held: 0 });
    fs.utimesSync(file, old, old);
    expect(await run()).toEqual({ transcriptsShipped: 1, transcriptsHeld: 0, failed: [], waits: false, held: 1 });
  });

  it('exits non-zero on any refusal and on any failure, and zero when neither happened', async () => {
    const cleanHome = tempMycoHomeWithMembership(f);
    f.bind(cleanHome);
    const clean = await f.cli({ mycoHome: cleanHome });
    expect(clean.ok).toBe(true);
    const missing = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === '/spores/save' && (await req.clone().text()).includes('"gotcha-part"')) return new Response('nope', { status: 404 });
      return f.rig.fetch(req);
    };
    const failingHome = tempMycoHomeWithMembership(f);
    f.bind(failingHome);
    expect((await f.cli({ fetch: missing, mycoHome: failingHome })).ok).toBe(false);
    f.rig.env.sqlite.run(`UPDATE sessions SET machine_id = 'machine_2' WHERE session_id = ?`, [SESSION_LIVE]);
    const refusedHome = tempMycoHomeWithMembership(f);
    f.bind(refusedHome);
    expect((await f.cli({ mycoHome: refusedHome })).ok).toBe(false);

    const report = await f.run({ dryRun: true });
    const base = report.projects[0];
    expect(legacyImportComplete({ ...report, projects: [base] })).toBe(true);
    expect(legacyImportComplete({ ...report, projects: [{ ...base, refusals: ['session x: refused'] }] })).toBe(false);
    expect(legacyImportComplete({ ...report, projects: [{ ...base, failures: ['spore x: the Deployment answered 404'] }] })).toBe(false);
  });

  it('resumes from its record without asking again for what finished', async () => {
    await f.run();
    let requests = 0;
    const counting = async (input: string | URL | Request, init?: RequestInit) => { requests += 1; return f.rig.fetch(input, init); };
    const again = await f.run({ fetch: counting });
    expect(again.projects[0].sessions.resumed).toBe(11);
    expect(requests).toBeLessThanOrEqual(2);
  });
});

import { IMPORT_FAULTS, faultAt, importSnapshot } from './helpers/import-differential.js';
import { LEGACY_RECONCILIATION_VERSION, LegacyLedger } from '@myco/member/legacy-ledger.js';

/** Linked vault and live-capture sessions, optionally including a transcript-only spore source. */
function narrowDifferentialVault(f: Fixture, sessionOnly = false): void {
  const db = openVault(f.vault);
  db.run('PRAGMA foreign_keys = OFF');
  db.run('DELETE FROM sessions WHERE id NOT IN (?, ?, ?)', [SESSION_PRUNED, SESSION_LIVE, sessionOnly ? CODEX_ROLLOUT : SESSION_LIVE]);
  db.run('DELETE FROM prompt_batches WHERE session_id NOT IN (?, ?)', [SESSION_PRUNED, SESSION_LIVE]);
  db.run("DELETE FROM plans WHERE id <> 'plan_file'");
  db.run("DELETE FROM spores WHERE id NOT IN (?, ?, ?)", ['gotcha-old', 'gotcha-new', sessionOnly ? 'gotcha-part' : 'gotcha-new']);
  db.run("DELETE FROM resolution_events WHERE id <> 'res_1'");
  db.run('DELETE FROM session_tombstones');
  db.close();
}

async function differentialImport(f: Fixture, fetch = f.rig.fetch, signal?: AbortSignal) {
  return runLegacyImport({ sources: [f.vault], serverUrl: SERVER }, {
    fetch, mycoHome: f.mycoHome, machineId: TEST_MACHINE_ID, sleep: async () => {}, signal, maxPasses: 2,
  });
}

describe('vault import fault/resume differential', () => {
  let restoreClock: () => void;
  beforeEach(() => {
    const clock = spyOn(Date, 'now').mockReturnValue(NOW_S * 1000);
    restoreClock = () => clock.mockRestore();
  });
  afterEach(() => restoreClock());

  for (const persistent of [false, true]) for (const kind of IMPORT_FAULTS) {
    it(`${kind}, ${persistent ? 'persistent' : 'single'} at every request: resume equals uninterrupted rows`, async () => {
      const originalHome = process.env.HOME;
      const base = await fixture();
      narrowDifferentialVault(base);
      const basePath = path.dirname(base.root);
      const counter = faultAt(base.rig.fetch, Infinity, kind, false, new AbortController());
      expect(legacyImportComplete(await differentialImport(base, counter.fetch))).toBe(true);
      const baseline = importSnapshot(base.rig.env.sqlite);
      const requests = counter.count();
      base.cleanup();
      try {
        for (let index = 1; index <= requests; index += 1) {
          const f = await fixture({ base: basePath });
          const controller = new AbortController();
          const fault = faultAt(f.rig.fetch, index, kind, persistent, controller);
          try {
            await differentialImport(f, fault.fetch, controller.signal);
            expect(legacyImportComplete(await differentialImport(f)), `${kind} ${persistent} request ${index}: complete`).toBe(true);
            expect(importSnapshot(f.rig.env.sqlite), `${kind} ${persistent} request ${index}`).toEqual(baseline);
          } finally { f.cleanup(); }
        }
      } finally { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; }
    }, 60_000);
  }
});
