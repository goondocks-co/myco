import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { MemberSpool } from '@myco/member/spool.js';
import { sessionStatePath } from '@myco/member/session-state.js';
import { routingKey } from '@myco/member/routing.js';
import { deploymentPath, readDeploymentMembership, writeDeploymentMembership, writeRegistryEntry, readRegistryEntry } from '@myco/member/registry.js';
/**
 * Importing a machine's existing history, against the real worker.
 *
 * The gate this feature is judged by is that running it twice changes nothing —
 * and "nothing" has to mean row counts AND blob keys AND requests, because the
 * expensive failure is invisible in row counts alone: the member uploads a
 * blob before the event that references it is admitted, so a re-import that
 * looked like a no-op in the store could still be charging bytes and stranding
 * objects on every run.
 *
 * Two failures here are silent by construction and are what most of this file
 * exists for:
 *
 *   - a transcript store is not project-scoped, so an import that does not
 *     attribute files a machine's other checkouts under whichever Project it
 *     happened to be looking at. Every row lands; every count looks right.
 *   - a moved or re-created file is a NEW identity over the same content, so
 *     re-deriving it mints new event ids for row identities that already
 *     exist. The projections refuse quietly, the event log doubles, and the
 *     conflict signal a live parse would raise never fires.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { IMPORT_DEADLINE, runImport, importUntilSettled, isMemberStatePath, type ImportOptions } from '@myco/member/import.js';
import { rootSlug } from '@myco/symbionts/transcript-attribution.js';
import {  } from '@myco-server-worker/ingest/parse.js';
import { memberRig, tempMycoHome, TEST_MACHINE_ID } from './helpers/server.js';
import { registerTestMember, runHook } from './helpers/hooks.js';
import { resolveCredential } from '@myco/member/credential.js';
import { repositoryAt } from '@myco/member/auto-join.js';
import { Client } from '@modelcontextprotocol/client';
import { deploymentTransport, resolveDeploymentUpstream } from '@myco/mcp/deployment-upstream.js';
import { memberTranscriptRoutingKey } from '@myco/member/transcript-routing.js';

const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

/** A Claude Code transcript of one turn, long enough to carry a head digest. */
function transcript(n: number): string {
  const pad = 'x'.repeat(5000);
  return line({ type: 'user', cwd: '/PLACEHOLDER', promptId: `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`, message: { content: `prompt ${n} ${pad}` }, timestamp: '2026-09-01T10:00:00Z' })
    + line({ type: 'assistant', message: { content: [{ type: 'text', text: `reply ${n}` }] }, timestamp: '2026-09-01T10:00:01Z' });
}

/**
 * A fake `~/.claude/projects/<slug>/<sessionId>.jsonl` store, with HOME pointed
 * at it.
 *
 * Every file is aged past the freshness floor, because that is what an archive
 * is: a store of files nothing has touched for a while. A fixture written at
 * the current instant is a store of sessions that are all still running, which
 * an import is right to leave alone — so a test that wants history has to say
 * so, and one that wants a live session says that instead.
 */
function store(root: string, cwds: readonly string[], perCwd = 2): { home: string; files: string[] } {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const files: string[] = [];
  let n = 0;
  for (const cwd of cwds) {
    const dir = path.join(home, '.claude', 'projects', `-${rootSlug(cwd)}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < perCwd; i += 1) {
      n += 1;
      const file = path.join(dir, `00000000-0000-4000-8000-${String(n).padStart(12, '0')}.jsonl`);
      fs.writeFileSync(file, transcript(n).replace('/PLACEHOLDER', cwd));
      files.push(file);
    }
  }
  for (const file of files) age(file);
  return { home, files };
}

/** Push a fixture's mtime past the freshness floor, so an import reads it as history. */
const age = (file: string, byMs = 60 * 60_000): void => {
  const at = new Date(Date.now() - byMs);
  fs.utimesSync(file, at, at);
};

async function rig(cwds: readonly string[], perCwd = 2, prebuilt?: { home: string; files: string[] }) {
  const env = await memberRig();
  const mycoHome = tempMycoHome();
  const root = prebuilt === undefined ? fs.mkdtempSync(path.join(os.tmpdir(), 'myco-import-')) : path.dirname(prebuilt.home);
  const { home, files } = prebuilt ?? store(root, cwds, perCwd);
  const held = process.env.HOME;
  process.env.HOME = home;

  // ONE PROJECT PER ROOT. Binding every root to the same Project would let a
  // pass that funnelled every candidate into the first Project pass every
  // assertion below.
  const projectOf = new Map<string, string>();
  cwds.forEach((cwd, i) => {
    const projectId = i === 0 ? 'proj_1' : `proj_${i + 1}`;
    projectOf.set(cwd, projectId);
    env.env.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`, [projectId, projectId, Date.now()]);
    registerTestMember({ mycoHome, token: env.token, tokenId: env.tokenId, projectId, serverUrl: 'https://member-test.invalid', root: cwd });
  });

  /** Every plan request: the Project its header named, and the candidates it carried. */
  const planRequests: Array<{ project: string; sessions: string[] }> = [];
  let uploads = 0;
  const recordingFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/blobs/')) uploads += 1;
    if (url.includes('/import/plan')) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { candidates?: Array<{ sessionId: string }> };
      planRequests.push({ project: headers.get('x-myco-project') ?? '', sessions: (parsed.candidates ?? []).map((c) => c.sessionId).sort() });
    }
    return env.fetch(input, init);
  };

  // `serverUrl` is an OPTION, not a dep: it is what the caller names, the same
  // way `myco login` names the Deployment it just redeemed.
  const run = (opts: Partial<ImportOptions> = {}) =>
    runImport({ serverUrl: 'https://member-test.invalid', ...opts }, { fetch: recordingFetch, mycoHome, machineId: TEST_MACHINE_ID, now: () => Date.now() });
  const blobKeys = (): string[] =>
    (env.env.sqlite.query(`SELECT key FROM blobs ORDER BY key`).all() as Array<{ key: string }>).map((r) => r.key);
  const snapshot = () => ({
    events: env.rows('events'), segments: env.rows('transcript_segments'), blobs: env.rows('blobs'),
    sessions: env.rows('sessions'), prompts: env.rows("events WHERE kind='prompt'"), keys: blobKeys(),
  });
  const restore = () => { if (held === undefined) delete process.env.HOME; else process.env.HOME = held; };
  const uploadCount = () => uploads;
  const resetUploads = () => { uploads = 0; };
  return { env, mycoHome, home, files, run, snapshot, blobKeys, restore, projectOf, planRequests, uploadCount, resetUploads };
}

describe('an import with a deadline', () => {
  it('ships no session past it, says so, and the next import brings the rest without sending any twice', async () => {
    const cwd = path.join(os.tmpdir(), 'myco-import-deadline');
    const r = await rig([cwd], 3);
    try {
      const until = Date.now() + 60_000;
      // The clock passes the deadline once the first session has sent anything.
      let late = false;
      let plans = 0;
      const fetch = async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/import/plan')) plans += 1;
        if (!url.includes('/import/plan')) late = true;
        return r.env.fetch(input, init);
      };
      const bounded = (at: number) => runImport({ serverUrl: 'https://member-test.invalid', until: at }, { fetch, mycoHome: r.mycoHome, machineId: TEST_MACHINE_ID, now: () => (late ? until + 1 : Date.now()) });
      const imported = (report: Awaited<ReturnType<typeof runImport>>) => report.projects.reduce((n, p) => n + p.agents.reduce((m, a) => m + a.imported, 0), 0);

      const none = await bounded(Date.now() - 1);
      // Past it before it starts: not even a plan is asked for.
      expect({ imported: imported(none), endedBy: none.projects.map((p) => p.endedBy), plans }).toEqual({ imported: 0, endedBy: [IMPORT_DEADLINE], plans: 0 });
      const one = await bounded(until);
      expect({ imported: imported(one), endedBy: one.projects.map((p) => p.endedBy) }).toEqual({ imported: 1, endedBy: [IMPORT_DEADLINE] });
      const rest = await r.run();
      expect(imported(rest)).toBe(2);
      const facts = r.env.env.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE kind IN ('session.start', 'session.end')`).get() as { n: number };
      expect(facts.n).toBe(3 * 2);
    } finally {
      r.restore();
    }
  });
});

describe('importing a machine of one project', () => {
  it('leaves a session another person captured on this machine for them, its state long gone or not, and says so', async () => {
    const r = await rig([path.join(os.tmpdir(), 'myco-import-people')]);
    const signIn = (memberId: string) => writeDeploymentMembership({ ...readDeploymentMembership('https://member-test.invalid', r.mycoHome)!, memberId }, { mycoHome: r.mycoHome });
    const grow = () => { for (const file of r.files) { fs.appendFileSync(file, line({ type: 'assistant', message: { content: [{ type: 'text', text: 'later' }] }, timestamp: '2026-09-01T11:00:00Z' })); age(file); } };
    try {
      signIn('mem_first');
      await r.run();
      const first = r.snapshot();
      signIn('mem_second');
      grow();
      r.resetUploads();
      const report = await r.run();
      expect(r.uploadCount()).toBe(0);
      expect(report.projects[0]!.agents[0]!.skipped).toEqual({ 'another-member': r.files.length });
      const spool = new MemberSpool({ projectId: report.projects[0]!.projectId, serverUrl: 'https://member-test.invalid' }, { mycoHome: r.mycoHome });
      const states = spool.stateSessionIds().map((id) => [sessionStatePath(spool.dir, id), fs.readFileSync(sessionStatePath(spool.dir, id))] as const);
      for (const [file] of states) fs.rmSync(file);
      expect((await r.run()).projects[0]!.agents[0]!.skipped).toEqual({ 'another-member': r.files.length });
      expect([states.length, r.uploadCount()]).toEqual([r.files.length, 0]);
      for (const [file, state] of states) fs.writeFileSync(file, state, { mode: 0o600 });
      signIn('mem_first');
      await r.run();
      expect(r.snapshot().segments).toBe(first.segments + r.files.length);
    } finally { r.restore(); }
  });

  it('is a no-op when run again, ships only a delta, and never re-derives a moved file', async () => {
    const cwd = path.join(os.tmpdir(), 'myco-import-alpha');
    const r = await rig([cwd]);
    try {
      // Run 1: everything on disk arrives.
      await r.run();
      const first = r.snapshot();
      expect(first.segments).toBeGreaterThan(0);
      expect(first.blobs).toBeGreaterThan(0);

      // Run 2: identical. No row, no blob, and no upload request.
      r.resetUploads();
      await r.run();
      expect(r.snapshot()).toEqual(first);
      expect(r.uploadCount()).toBe(0);

      // Run 3: one transcript grows. Only its delta lands.
      fs.appendFileSync(r.files[0], line({ type: 'assistant', message: { content: [{ type: 'text', text: 'later' }] }, timestamp: '2026-09-01T11:00:00Z' }));
      age(r.files[0]);
      await r.run();
      const third = r.snapshot();
      expect(third.segments).toBe(first.segments + 1);

      // Run 4: one transcript is RE-CREATED in place — the same path and the
      // same content under a new inode, which is a new identity. Re-deriving it
      // would mint fresh event ids for row identities that already exist: the
      // projections would refuse quietly, the event log would double, and the
      // conflict a live parse raises would never fire. Only the head digest
      // tells this from a rotation, so only an equal digest refuses it.
      const content = fs.readFileSync(r.files[1]);
      fs.writeFileSync(`${r.files[1]}.tmp`, content);
      fs.renameSync(`${r.files[1]}.tmp`, r.files[1]);
      age(r.files[1]);
      await r.run();
      expect(r.snapshot()).toEqual(third);

      // The session's facts are sent once, not once per run. Four runs over two
      // sessions is four fact events, not sixteen: a re-sent `session.start`
      // and `session.end` are two more rows for a session that has not changed.
      const facts = r.env.env.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE kind IN ('session.start', 'session.end')`).get() as { n: number };
      expect(facts.n).toBe(r.files.length * 2);
    } finally {
      r.restore();
    }
  });
});

describe('importing a machine of several projects', () => {
  it('imports every checkout bound to the Deployment, each under its own Project', async () => {
    const alpha = path.join(os.tmpdir(), 'myco-import-a');
    const beta = path.join(os.tmpdir(), 'myco-import-b');
    const r = await rig([alpha, beta]);
    try {
      const report = await r.run();
      // Both roots are bound, to DIFFERENT Projects, so both are imported under
      // their own. A rule that attributed to one Project and dropped the rest
      // would import half of this and report itself complete.
      expect(report.projects.map((p) => p.projectId).sort()).toEqual(['proj_1', 'proj_2']);
      const imported = report.projects.flatMap((p) => p.agents).reduce((n, a) => n + a.imported, 0);
      expect({ imported, unattributable: report.unattributable }).toEqual({ imported: 4, unattributable: 0 });

      // Two Projects, two files each, so a machine-wide `found` reads 4 where
      // the truth is 2. One Project, or one file each, and the two numbers are
      // the same and the count could revert with nothing failing.
      expect(report.projects.map((project) => project.agents.map((a) => [a.found, a.imported]))).toEqual([[[2, 2]], [[2, 2]]]);

      // One request per Project, and every candidate in a request belongs to
      // the Project that request's header names. Asserted on the wire: a
      // candidate offered under the wrong Project and filtered afterwards would
      // satisfy a report-only assertion.
      expect(r.planRequests).toHaveLength(2);
      for (const request of r.planRequests) {
        const cwd = [...r.projectOf].find(([, id]) => id === request.project)?.[0];
        expect({ project: request.project, known: cwd !== undefined }).toEqual({ project: request.project, known: true });
        for (const sessionId of request.sessions) {
          const file = r.files.find((f) => f.endsWith(`${sessionId}.jsonl`));
          expect({ sessionId, inProject: file !== undefined && fs.readFileSync(file, 'utf8').includes(`"cwd":"${cwd}"`) })
            .toEqual({ sessionId, inProject: true });
        }
      }
    } finally {
      r.restore();
    }
  });

  it('leaves a transcript whose root no binding names, and one it cannot place at all', async () => {
    const bound = path.join(os.tmpdir(), 'myco-import-bound');
    const stranger = path.join(os.tmpdir(), 'myco-import-stranger');
    const r = await rig([bound]);
    try {
      // A second checkout's transcripts sit in the same store; nothing on this
      // Deployment names that root.
      const dir = path.join(r.home, '.claude', 'projects', `-${rootSlug(stranger)}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '00000000-0000-4000-8000-000000000099.jsonl'), transcript(99).replace('/PLACEHOLDER', stranger));
      // And one that names no project anywhere.
      const orphan = path.join(r.home, '.claude', 'projects', 'no-project-here');
      fs.mkdirSync(orphan, { recursive: true });
      fs.writeFileSync(path.join(orphan, '00000000-0000-4000-8000-000000000098.jsonl'), transcript(98).replace('"cwd":"/PLACEHOLDER",', ''));

      const report = await r.run();
      const imported = report.projects.flatMap((p) => p.agents).reduce((n, a) => n + a.imported, 0);
      // Three distinct outcomes, each named: imported, belongs to a checkout
      // this Deployment holds no Project for, and cannot be placed at all.
      expect({ imported, unbound: report.unbound, unattributable: report.unattributable })
        .toEqual({ imported: 2, unbound: 1, unattributable: 1 });
    } finally {
      r.restore();
    }
  });
});

describe('choosing which Deployment to import into', () => {
  it('offers identical plugin session ids only to their pinned Deployment, including after a repository rebind', async () => {
    const aUrl = 'https://import-a.invalid';
    const bUrl = 'https://import-b.invalid';
    const projectId = 'proj_same';
    const sessionId = 'same-session';
    const a = await memberRig({ projectId });
    const b = await memberRig({ projectId });
    const mycoHome = tempMycoHome();
    const previousMycoHome = process.env.MYCO_HOME;
    process.env.MYCO_HOME = mycoHome;
    try {
      const roots = [path.join(mycoHome, 'repo-a'), path.join(mycoHome, 'repo-b')];
      for (const root of roots) fs.mkdirSync(root);
      const entries = [
        registerTestMember({ mycoHome, root: roots[0], serverUrl: aUrl, projectId, token: a.token, tokenId: a.tokenId }),
        registerTestMember({ mycoHome, root: roots[1], serverUrl: bUrl, projectId, token: b.token, tokenId: b.tokenId }),
      ];
      for (const entry of entries) {
        const scope = path.join(mycoHome, 'member', 'transcripts', routingKey(entry));
        const file = path.join(scope, 'opencode', `${sessionId}.jsonl`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(path.join(scope, 'destination.json'), `${JSON.stringify({ serverUrl: entry.serverUrl, projectId })}\n`, { mode: 0o600 });
        fs.writeFileSync(file, line({ type: 'user', cwd: entry.root, message: { role: 'user', content: entry.serverUrl } }));
        age(file);
      }

      const decoyHome = path.join(mycoHome, 'decoy-home');
      const decoyScope = path.join(decoyHome, 'member', 'transcripts', routingKey(entries[0]));
      fs.mkdirSync(path.join(decoyScope, 'opencode'), { recursive: true });
      fs.writeFileSync(path.join(decoyScope, 'destination.json'), JSON.stringify({ serverUrl: aUrl, projectId }), { mode: 0o600 });
      fs.writeFileSync(path.join(decoyScope, 'opencode', `${sessionId}.jsonl`), line({ type: 'user', cwd: roots[0], message: { role: 'user', content: 'foreign member home' } }));
      process.env.MYCO_HOME = decoyHome;
      const offers: Array<{ serverUrl: string; sessions: string[] }> = [];
      const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init);
        const serverUrl = request.url.startsWith(aUrl) ? aUrl : bUrl;
        expect(request.headers.get('authorization') === `Bearer ${serverUrl === aUrl ? a.token : b.token}`).toBe(true);
        if (new URL(request.url).pathname === '/import/plan') {
          const body = await request.clone().json() as { candidates: Array<{ sessionId: string }> };
          offers.push({ serverUrl, sessions: body.candidates.map((candidate) => candidate.sessionId) });
        }
        return (serverUrl === aUrl ? a : b).fetch(request);
      };
      const run = (serverUrl: string) => runImport({ serverUrl, agent: 'opencode', dryRun: true }, {
        fetch, mycoHome, machineId: TEST_MACHINE_ID, now: Date.now,
      });

      await run(aUrl);
      await run(bUrl);
      expect(offers).toEqual([
        { serverUrl: aUrl, sessions: [sessionId] },
        { serverUrl: bUrl, sessions: [sessionId] },
      ]);

      writeRegistryEntry({ ...entries[1], root: roots[0] }, { mycoHome });
      offers.length = 0;
      await run(bUrl);
      expect(offers).toEqual([{ serverUrl: bUrl, sessions: [sessionId] }]);
    } finally {
      if (previousMycoHome === undefined) delete process.env.MYCO_HOME;
      else process.env.MYCO_HOME = previousMycoHome;
    }
  });

  it('imports into the Deployment it was given, on a machine that belongs to two', async () => {
    const cwd = path.join(os.tmpdir(), 'myco-import-two-a');
    const other = path.join(os.tmpdir(), 'myco-import-two-b');
    const r = await rig([cwd]);
    try {
      const secondary = await memberRig({ projectId: 'proj_9' });
      registerTestMember({ mycoHome: r.mycoHome, token: secondary.token, tokenId: secondary.tokenId, projectId: 'proj_9', serverUrl: 'https://other.invalid', root: other });

      const report = await r.run();
      expect(report.refused).toBeUndefined();
      expect(report.projects.map((p) => p.projectId)).toEqual(['proj_1']);
      // Every request went to the Deployment named, not to whichever sorted first.
      expect(r.planRequests.map((q) => q.project)).toEqual(['proj_1']);
      expect(report.projects[0].agents.reduce((n, a) => n + a.imported, 0)).toBe(2);
    } finally {
      r.restore();
    }
  });

  it('refuses rather than guessing when a machine belongs to two and nothing names one', async () => {
    const cwd = path.join(os.tmpdir(), 'myco-import-ambig-a');
    const other = path.join(os.tmpdir(), 'myco-import-ambig-b');
    const r = await rig([cwd]);
    try {
      registerTestMember({ mycoHome: r.mycoHome, token: r.env.token, tokenId: r.env.tokenId, projectId: 'proj_9', serverUrl: 'https://other.invalid', root: other });
      // No `serverUrl`, and a working directory that names neither binding.
      const report = await runImport({ cwd: os.tmpdir() } as never, { fetch: r.env.fetch, mycoHome: r.mycoHome, machineId: TEST_MACHINE_ID, cwd: os.tmpdir() });
      expect(report.refused).toContain('2 Deployments');
      expect(report.projects).toEqual([]);
    } finally {
      r.restore();
    }
  });
});

describe('a transcript that may still be being written', () => {
  it('is left to the agent writing it, while a stale one beside it is imported', async () => {
    const cwd = path.join(os.tmpdir(), 'myco-import-active');
    const r = await rig([cwd], 2);
    try {
      // One file untouched for an hour, one written a moment ago. Only the
      // stale one is history; importing the fresh one would declare a session
      // over that has not finished, and hand a half-finished session to
      // whatever reads ended sessions.
      const stale = new Date(Date.now() - 60 * 60_000);
      fs.utimesSync(r.files[0], stale, stale);
      fs.utimesSync(r.files[1], new Date(), new Date());

      const report = await r.run();
      const claude = report.projects[0]?.agents.find((a) => a.agent === 'claude-code');
      expect({ imported: claude?.imported, active: report.active }).toEqual({ imported: 1, active: 1 });

      // The one that was shipped is the stale one, named rather than inferred.
      const sessions = (r.env.env.sqlite.query(`SELECT session_id FROM sessions ORDER BY session_id`).all() as Array<{ session_id: string }>).map((x) => x.session_id);
      expect(sessions).toEqual([path.basename(r.files[0], '.jsonl')]);

      // And once it goes quiet, the same import takes it: the floor defers, it
      // does not exclude.
      fs.utimesSync(r.files[1], stale, stale);
      const second = await r.run();
      expect({ imported: second.projects[0]?.agents.find((a) => a.agent === 'claude-code')?.imported, active: second.active }).toEqual({ imported: 1, active: 0 });
    } finally {
      r.restore();
    }
  });
});

describe('a transcript its agent has compressed since', () => {
  it('is imported as the file it was, and not again where the Deployment holds it', async () => {
    const cwd = path.join(os.tmpdir(), 'myco-import-compressed');
    const r = await rig([cwd], 2);
    const compress = (file: string) => {
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(`${file}.zst`, zstdCompressSync(fs.readFileSync(file)));
      fs.utimesSync(`${file}.zst`, atime, mtime);
      fs.unlinkSync(file);
    };
    try {
      const sizes = r.files.map((file) => fs.statSync(file).size);
      compress(r.files[0]);
      await r.run();
      expect((r.env.env.sqlite.query('SELECT size FROM transcripts ORDER BY session_id').all() as Array<{ size: number }>).map((row) => row.size)).toEqual(sizes);

      const complete = r.snapshot();
      compress(r.files[1]);
      r.resetUploads();
      await r.run();
      expect({ snapshot: r.snapshot(), uploads: r.uploadCount() }).toEqual({ snapshot: complete, uploads: 0 });
    } finally {
      r.restore();
    }
  });
});

describe('what an import leaves behind, and what stops it', () => {
  it('resumes a killed pass from the byte the Deployment acknowledged', async () => {
    const cwd = path.join(os.tmpdir(), 'myco-import-resume');
    const r = await rig([cwd], 1);
    try {
      // The first pass dies after the plan and before any segment lands.
      let planned = false;
      const dying = async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (planned && url.includes('/events')) throw new Error('connection lost');
        if (url.includes('/import/plan')) planned = true;
        return r.env.fetch(input, init);
      };
      await runImport({ serverUrl: 'https://member-test.invalid' }, { fetch: dying, mycoHome: r.mycoHome, machineId: TEST_MACHINE_ID }).catch(() => null);

      // The second pass completes, and lands what an uninterrupted one would:
      // the state file carries the pointer, nothing else is remembered between
      // runs. Deriving those bytes into rows is the Deployment's half and its
      // own tick's; what is asserted here is that the bytes arrived exactly once.
      await r.run();
      const complete = r.snapshot();
      expect({ segments: complete.segments, sessions: complete.sessions }).toEqual({ segments: 1, sessions: 1 });

      // And a third pass over the completed session ships nothing more.
      r.resetUploads();
      await r.run();
      expect({ snapshot: r.snapshot(), uploads: r.uploadCount() }).toEqual({ snapshot: complete, uploads: 0 });
    } finally {
      r.restore();
    }
  });
});

describe('what an import will not read', () => {
  it('refuses any path inside the member’s own state, whatever a manifest declares', () => {
    const home = '/fixture/myco-home';
    for (const inside of ['spool/proj_1/s1.jsonl', 'spool/proj_1/blobs/abc', 'deployments/aaaa.json', 'projects/bbbb.json']) {
      expect({ path: inside, refused: isMemberStatePath(`${home}/member/${inside}`, home) }).toEqual({ path: inside, refused: true });
    }
    // A store Myco keeps beside its own state is not its own state.
    expect(isMemberStatePath(`${home}/member/transcripts/opencode/s1.jsonl`, home)).toBe(false);
  });
});

import { faultAt, importSnapshot } from './helpers/import-differential.js';

describe('transcript fault/resume differential', () => {
  let restoreClock: () => void;
  beforeEach(() => {
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now());
    restoreClock = () => clock.mockRestore();
  });
  afterEach(() => restoreClock());

  for (const [kind, persistent] of [['ackloss', true], ['abortack', false]] as const) {
    it(`${kind}, ${persistent ? 'persistent' : 'single'} at every request: resume equals uninterrupted rows`, async () => {
      const cwds = [path.join(os.tmpdir(), 'differential-a'), path.join(os.tmpdir(), 'differential-b')];
      const base = await rig(cwds, 1);
      fs.appendFileSync(base.files[0]!, ' '.repeat(600_000));
      age(base.files[0]!);
      const counter = faultAt(base.env.fetch, Infinity, kind, false, new AbortController());
      const options = { serverUrl: 'https://member-test.invalid', windowDays: 3650 };
      const deps = { machineId: TEST_MACHINE_ID, sleep: async () => {}, maxPasses: 2 };
      await importUntilSettled(options, { ...deps, fetch: counter.fetch, mycoHome: base.mycoHome });
      const baseline = importSnapshot(base.env.env.sqlite);
      base.restore();
      for (let index = 1; index <= counter.count(); index += 1) {
        const r = await rig(cwds, 1, base);
        const controller = new AbortController();
        const fault = faultAt(r.env.fetch, index, kind, persistent, controller);
        try {
          await runImport(options, { ...deps, fetch: fault.fetch, mycoHome: r.mycoHome, signal: controller.signal });
          const resumed = await importUntilSettled(options, { ...deps, fetch: r.env.fetch, mycoHome: r.mycoHome });
          expect(resumed.projects.every((p) => p.endedBy === undefined && !p.notAttempted), `${kind} ${persistent} request ${index}`).toBe(true);
          expect(importSnapshot(r.env.env.sqlite), `${kind} ${persistent} request ${index}`).toEqual(baseline);
        } finally { r.restore(); }
      }
    });
  }

  it('stops, sending nothing, when the membership leaves the machine as the import runs', async () => {
    const r = await rig([path.join(os.tmpdir(), 'signed-out-a'), path.join(os.tmpdir(), 'signed-out-b')], 1);
    try {
      const report = await runImport({ serverUrl: 'https://member-test.invalid' }, { mycoHome: r.mycoHome, machineId: TEST_MACHINE_ID, fetch: async () => { throw new Error('asked'); },
        now: () => { fs.rmSync(deploymentPath('https://member-test.invalid', r.mycoHome), { force: true }); return Date.now(); } });
      expect(report.projects).toEqual([expect.objectContaining({ endedBy: 'membership-unavailable', stoppedBy: expect.stringContaining('myco login') }), expect.objectContaining({ notAttempted: true })]);
    } finally { r.restore(); }
  });
});

describe('worktree capture and import attribution (#1722)', () => {
  function repository(base: string, name: string): { root: string; tree: string } {
    const root = path.join(base, 'Repos', name);
    const tree = path.join(base, '.herdr', 'worktrees', name, 'feature');
    fs.mkdirSync(root, { recursive: true });
    const git = (...args: string[]) => {
      expect(Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'ignore', stderr: 'ignore' }).exitCode).toBe(0);
    };
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git('worktree', 'add', '-q', '-b', 'feature', tree);
    fs.mkdirSync(path.join(tree, 'src'));
    return { root, tree };
  }

  it('captures and imports a connected worktree under the same repository Project', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-worktree-')));
    const { root, tree } = repository(base, 'connected');
    const cwd = path.join(tree, 'src');
    const r = await rig([root], 1, store(base, [cwd], 1));
    const heldHome = process.env.MYCO_HOME;
    process.env.MYCO_HOME = r.mycoHome;
    try {
      const credential = resolveCredential('registry', { cwd, mycoHome: r.mycoHome });
      expect(credential?.projectId).toBe('proj_1');
      expect(credential?.root).toBe(root);
      expect(repositoryAt(cwd, r.mycoHome).root).toBe(root);
      const liveFile = path.join(base, 'live.jsonl');
      fs.writeFileSync(liveFile, transcript(2).replace('/PLACEHOLDER', cwd));
      const live = await runHook('session-start', { cwd, session_id: 'worktree-live-session', transcript_path: liveFile, source: 'startup' }, { fetch: r.env.fetch, helpers: 'run' });
      expect(live.stderr).not.toContain('dropped');
      expect(live.stderr).not.toContain('no registry entry');
      expect(r.env.env.sqlite.query('SELECT project_id FROM sessions WHERE session_id = ?').get('worktree-live-session')).toEqual({ project_id: 'proj_1' });
      const report = await r.run();
      expect(report.unbound).toBe(0);
      expect(report.projects.map((p) => [p.projectId, p.agents[0].imported])).toEqual([['proj_1', 1]]);
      expect(r.planRequests).toEqual([{ project: credential!.projectId, sessions: [path.basename(r.files[0], '.jsonl')] }]);
    } finally {
      r.restore();
      if (heldHome === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = heldHome;
    }
  });

  it('keeps GIT_DIR-only steering on personal from nested and linked working directories', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-worktree-')));
    const { root, tree } = repository(base, 'homelab-steered');
    const nested = path.join(root, 'sub', 'deep'); fs.mkdirSync(nested, { recursive: true });
    const r = await rig([root], 1, store(base, [nested], 1));
    const held = { MYCO_HOME: process.env.MYCO_HOME, GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    process.env.MYCO_HOME = r.mycoHome; process.env.GIT_DIR = path.join(root, '.git'); delete process.env.GIT_WORK_TREE;
    try {
      recordDefaultDeployment('http://127.0.0.1:9102', { mycoHome: r.mycoHome });
      registerTestMember({ mycoHome: r.mycoHome, root, serverUrl: 'http://127.0.0.1:9101', projectId: 'proj_homelab', token: r.env.token, tokenId: r.env.tokenId });
      for (const [i, cwd] of [nested, tree].entries()) {
        let holds = 0;
        expect(resolveCredential('registry', { cwd, mycoHome: r.mycoHome, claimsUnconnected: () => { holds += 1; return true; } })).toMatchObject({ root, projectId: 'proj_homelab', serverUrl: 'http://127.0.0.1:9101' });
        expect(holds).toBe(0);
        const session = `steered-personal-${i}`;
        const live = await runHook('session-start', { cwd, session_id: session, transcript_path: r.files[0], source: 'startup' }, { fetch: async () => { throw new Error('ECONNREFUSED'); } });
        expect(live.stderr).toBe('');
        expect(new MemberSpool(readRegistryEntry(root, r.mycoHome)!, { mycoHome: r.mycoHome }).readRecords(session).some((record) => record?.kind === 'session.start')).toBe(true);
      }
    } finally {
      for (const [name, value] of Object.entries(held)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      r.restore();
    }
  });

  it('excludes a connected scratch worktree from live capture, plugin routing and import alike', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-worktree-')));
    const { root } = repository(base, 'scratch-main');
    const tree = path.join(os.tmpdir(), 'claude-test', crypto.randomUUID(), 'scratchpad', 'lane');
    expect(Bun.spawnSync(['git', 'worktree', 'add', '-q', '-b', 'scratch', tree], { cwd: root, stdout: 'ignore', stderr: 'ignore' }).exitCode).toBe(0);
    const r = await rig([root], 1, store(base, [tree], 1));
    const held = process.env.MYCO_HOME; process.env.MYCO_HOME = r.mycoHome;
    try {
      expect(resolveCredential('registry', { cwd: tree, mycoHome: r.mycoHome })?.projectId).toBe('proj_1');
      const upstream = resolveDeploymentUpstream('registry', { cwd: tree, mycoHome: r.mycoHome });
      expect(upstream?.projectId).toBe('proj_1');
      const client = new Client({ name: 'scratch-read', version: '1' });
      try {
        await client.connect(deploymentTransport(upstream!, {}, r.env.fetch));
        const tools = await client.listTools();
        expect(tools.tools.some((tool) => tool.name === 'myco_search')).toBe(true);
      } finally { await client.close(); }
      const live = await runHook('session-start', { cwd: tree, session_id: 'scratch-live', transcript_path: r.files[0], source: 'startup' }, { fetch: async () => { throw new Error('ECONNREFUSED'); } });
      expect(live.stderr).toBe('[myco] member: agent scratch directory — no capture\n');
      expect(live.starts).toEqual([]);
      expect(() => memberTranscriptRoutingKey('registry', tree, r.mycoHome, process.env)).toThrow(live.stderr.trim());
      expect(fs.existsSync(path.join(r.mycoHome, 'member', 'transcripts'))).toBe(false);
      const spool = new MemberSpool(readRegistryEntry(root, r.mycoHome)!, { mycoHome: r.mycoHome });
      expect(spool.readRecords('scratch-live')).toEqual([]);
      const report = await r.run();
      expect(report.projects).toEqual([]); expect(report.dropped).toBe(1);
      expect(r.planRequests).toEqual([]);
    } finally {
      r.restore();
      if (held === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = held;
    }
  });

  it('keeps a personal homelab worktree off work, including deleted records and explicit maps', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-worktree-')));
    const work = repository(base, 'work');
    const personal = repository(base, 'homelab');
    const missingCwd = path.join(personal.tree, 'removed-directory');
    const r = await rig([work.root], 1, store(base, [personal.tree, missingCwd], 1));
    const personalServer = await memberRig();
    try {
      registerTestMember({ mycoHome: r.mycoHome, root: personal.root, serverUrl: 'https://personal-test.invalid', projectId: 'proj_1', token: personalServer.token, tokenId: personalServer.tokenId });
      recordDefaultDeployment('https://member-test.invalid', { mycoHome: r.mycoHome });
      for (const deleted of [false, true]) {
        if (deleted) fs.rmSync(personal.tree, { recursive: true });
        const report = await r.run({ mappings: [{ from: base, to: work.root }] });
        expect(report.projects).toEqual([]);
        expect(report.unboundDirectories).toEqual({ [personal.tree]: 1, [missingCwd]: 1 });
        expect(r.planRequests).toEqual([]);
        const imported = await runImport({ serverUrl: 'https://personal-test.invalid' }, { fetch: personalServer.fetch, mycoHome: r.mycoHome, machineId: TEST_MACHINE_ID });
        expect(imported.projects.map((p) => [p.projectId, p.agents[0].imported])).toEqual([['proj_1', deleted ? 0 : 2]]);
      }
    } finally { r.restore(); }
  });
});
