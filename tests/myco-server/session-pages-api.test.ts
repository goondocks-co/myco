/**
 * The project home and the session pages through the product surface.
 *
 * A project that has captured nothing answers an empty feed and zero counts,
 * and 404 names only a project this caller may not see. The feed is one page
 * across sessions, runs and spores, newest first, and never another project's.
 */
import { describe, expect, it } from 'bun:test';
import { envelope, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { reportSessionArtifact } from '@myco-server-worker/core/session-artifacts.js';
import { asOwner, asOwnerPatch, OWNER_ENV } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';
import { activity_MAX_FEED as MAX_FEED } from '@myco-server-worker/read/catalog/activity.js';
import type { SessionFamily } from '@myco-server-worker/read/family.js';
import { tombstoneSession } from './helpers/session-deletion.js';

const NOW = 1_700_000_000_000;

async function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  const sqlite = fixture.sqlite;
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, ?)`, [NOW]);
  const session = (project: string, id: string, at: number, over: { agent?: string; branch?: string; endedAt?: number } = {}) =>
    sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at)
                VALUES (1, ?, ?, 'm1', 'tok_1', ?, ?, ?, ?, ?, ?)`, [project, id, at, at, over.agent ?? null, over.branch ?? null, at, over.endedAt ?? null]);
  const run = (project: string, id: string, at: number | null, task: string | null, status = 'completed') =>
    sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES (?, ?, 'agent_1', ?, ?, ?)`, [project, id, task, status, at]);
  const spore = (project: string, id: string, at: number, status: string) =>
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, created_at) VALUES (?, ?, 'agent_1', 'gotcha', ?, ?, ?)`, [project, id, status, `body of ${id}`, at]);
  const get = async (path: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await worker.fetch(await asOwner(fixture.db, path), env);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const patch = async (path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await worker.fetch(await asOwnerPatch(fixture.db, path, body), env);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { ...fixture, sqlite, env, get, patch, session, run, spore };
}

const ids = (body: Record<string, unknown>): string[] => (body.items as { type: string; id: string }[]).map((i) => `${i.type}:${i.id}`);

describe('the project home', () => {
  it('answers an empty feed and zero counts for a project that has captured nothing, and 404 for one the caller cannot see', async () => {
    const { get } = await harness();
    expect(await get('/api/projects/proj_1/activity')).toEqual({
      status: 200,
      body: { items: [], hasMore: false, nextCursor: null, building: false, stats: { state: 'ready', sessions: 0, openSessions: 0, sessionsLast7d: 0, prompts: 0, toolCalls: 0, plans: 0, attachments: 0, lastActivityAt: null } },
    });
    expect((await get('/api/projects/absent/activity')).status).toBe(404);
  });

  it('interleaves sessions, runs and active spores newest first, inside the project only', async () => {
    const { get, session, run, spore } = await harness();
    session('proj_1', 's_old', NOW + 1, { agent: 'claude-code', branch: 'main' });
    run('proj_1', 'r_mid', NOW + 2, null);
    spore('proj_1', 'sp_new', NOW + 3, 'active');
    spore('proj_1', 'sp_gone', NOW + 4, 'superseded');
    spore('proj_1', 'sp_dead', NOW + 5, 'obsolete');
    run('proj_1', 'r_pending', null, 'digest', 'pending');
    session('proj_2', 's_other', NOW + 9, { agent: 'other' });

    const { body } = await get('/api/projects/proj_1/activity');
    expect(ids(body)).toEqual(['spore:sp_new', 'run:r_mid', 'session:s_old']);
    const items = body.items as { type: string; summary: string; sessionId: string | null; at: number }[];
    expect(items.map((i) => [i.summary, i.sessionId])).toEqual([
      ['gotcha: body of sp_new', null], ['run — completed', null], ['claude-code', 's_old'],
    ]);
  });

  it('serves no more than the ceiling, and refuses a limit that is not a number', async () => {
    const { get, session } = await harness();
    for (let i = 0; i < MAX_FEED + 5; i += 1) session('proj_1', `s${i}`, NOW + i);
    expect(((await get('/api/projects/proj_1/activity?limit=1000')).body.items as unknown[]).length).toBe(MAX_FEED);
    expect(((await get('/api/projects/proj_1/activity?limit=3')).body.items as unknown[]).length).toBe(3);
    expect((await get('/api/projects/proj_1/activity?limit=three')).status).toBe(400);
  });

  it('counts sessions, open sessions and the week\'s sessions from the rows it holds', async () => {
    const { get, session } = await harness();
    session('proj_1', 's_open', NOW);
    session('proj_1', 's_done', NOW - 1, { endedAt: NOW });
    session('proj_2', 's_other', NOW);
    const stats = (await get('/api/projects/proj_1/activity')).body.stats as Record<string, unknown>;
    expect({ sessions: stats.sessions, open: stats.openSessions, last: stats.lastActivityAt }).toEqual({ sessions: 2, open: 1, last: NOW });
  });
});

describe('the session pages', () => {

  it('carries the member behind a session through the list and the detail, and names the machine only to the member it belongs to', async () => {
    const { get, session, sqlite } = await harness();
    session('proj_1', 's1', NOW, { agent: 'claude-code', branch: 'main' });
    sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at) VALUES ('mem_a', 'chris', 1)`);
    sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at, label) VALUES ('m1', 'mem_a', 1, 'chris-laptop'), ('m_own', 'mem_machine_1', 1, 'studio')`);
    sqlite.run(`INSERT INTO member_credentials (id, member_id, token_hash, machine_id, runtime_label, runtime_kind, issued_at, expires_at, lineage_root, lineage_started_at)
                VALUES ('tok_1', 'mem_a', 'h', 'm1', 'laptop', 'host', 1, 99, 'tok_1', 1), ('tok_own', 'mem_machine_1', 'h2', 'm_own', 'studio-host', 'host', 1, ?, 'tok_own', 1)`, [NOW * 2]);
    sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, started_at) VALUES (1, 'proj_1', 's_own', 'm_own', 'tok_own', ?, ?, ?)`, [NOW - 1, NOW - 1, NOW - 1]);
    const list = (await get('/api/projects/proj_1/sessions')).body.rows as Record<string, unknown>[];
    const across = (await get('/api/sessions')).body.rows as Record<string, unknown>[];
    const detail = (await get('/api/projects/proj_1/sessions/s1')).body.session as Record<string, unknown>;
    const own = (await get('/api/projects/proj_1/sessions/s_own')).body.session as Record<string, unknown>;
    // Another member's session names that member, and never the machine it came from.
    for (const row of [list.find((r) => r.sessionId === 's1')!, across.find((r) => r.sessionId === 's1')!, detail]) {
      expect([row.memberLabel, row.runtimeLabel, row.runtimeKind]).toEqual(['chris', null, 'host']);
    }
    // The viewer's own session names the machine by the name it holds.
    for (const row of [list.find((r) => r.sessionId === 's_own')!, across.find((r) => r.sessionId === 's_own')!, own]) expect(row.runtimeLabel).toBe('studio');
    for (const body of [list, across, detail, own]) expect(JSON.stringify(body)).not.toMatch(/chris-laptop|"laptop"/);
  });
});

describe('a session\'s plans', () => {
  async function plans() {
    const h = await harness();
    h.session('proj_1', 's1', NOW);
    h.session('proj_1', 's2', NOW);
    const plan = (session: string, key: string, title: string, status: string, at: number, project = 'proj_1') =>
      h.sqlite.run(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
                    VALUES (?, ?, ?, ?, 'm1', ?, 'body', ?, ?, ?, ?, 'tok_1', ?)`, [project, key, session, `e_${key}`, title, `h_${key}`, status, at, at, at]);
    return { ...h, plan };
  }
  const keys = (body: Record<string, unknown>) => (body.rows as { planKey: string }[]).map((r) => r.planKey);

  it('narrows to one status inside the session only, and refuses a text filter for search', async () => {
    const { get, plan } = await plans();
    plan('s1', 'k_done_match', 'Ship the search box', 'completed', NOW + 1);
    plan('s1', 'k_open_match', 'Search the plans', 'active', NOW + 2);
    plan('s1', 'k_done_other', 'Tidy the docs', 'completed', NOW + 3);
    plan('s2', 'k_elsewhere', 'Search elsewhere', 'completed', NOW + 4);
    plan('s1', 'k_other_project', 'Search in another project', 'completed', NOW + 5, 'proj_2');
    const base = '/api/projects/proj_1/sessions/s1/plans';
    expect(keys((await get(base)).body)).toEqual(['k_done_match', 'k_open_match', 'k_done_other']);
    expect(keys((await get(`${base}?status=completed`)).body)).toEqual(['k_done_match', 'k_done_other']);
    const refused = await get(`${base}?q=SEARCH`);
    expect({ status: refused.status, reason: refused.body.reason }).toEqual({ status: 400, reason: expect.stringContaining('Next call: myco_search {"query":"SEARCH","type":"plan","mode":"fts","project":"proj_1","session_id":"s1"}') });
  });

  it('pages the filtered set by its cursor', async () => {
    const { get, plan } = await plans();
    for (let i = 0; i < 5; i += 1) plan('s1', `k_noise_${i}`, `Noise ${i}`, 'active', NOW + i);
    plan('s1', 'k_late_a', 'Late match one', 'abandoned', NOW + 10);
    plan('s1', 'k_late_b', 'Late match two', 'abandoned', NOW + 11);
    const base = '/api/projects/proj_1/sessions/s1/plans';
    expect(keys((await get(`${base}?limit=2`)).body)).toEqual(['k_noise_0', 'k_noise_1']);
    const first = (await get(`${base}?limit=1&status=abandoned`)).body;
    expect(keys(first)).toEqual(['k_late_a']);
    const second = (await get(`${base}?limit=1&status=abandoned&cursor=${encodeURIComponent(first.cursor as string)}`)).body;
    expect([keys(second), second.cursor]).toEqual([['k_late_b'], null]);
  });

  it('refuses a status the catalogue does not hold, and the other children ignore the plan filters', async () => {
    const { get, plan } = await plans();
    plan('s1', 'k1', 'One', 'active', NOW);
    for (const status of ['all', 'done', '']) {
      expect((await get(`/api/projects/proj_1/sessions/s1/plans?status=${status}`)).status).toBe(400);
    }
    expect((await get('/api/projects/proj_1/sessions/s1/attachments?status=bogus')).status).toBe(200);
  });
});

describe('a project\'s name', () => {
  it('is renamed by the owner, archived or not, under the creation grammar, and 404 names only an absent project', async () => {
    const { get, patch, sqlite } = await harness();
    expect(await patch('/api/projects/proj_1', { name: '  Myco  ' })).toEqual({ status: 200, body: { projectId: 'proj_1', name: 'Myco' } });
    expect((await patch('/api/projects/proj_1', { name: '   ' })).status).toBe(400);
    const listed = (await get('/api/projects')).body.projects as { projectId: string; name: string }[];
    expect(listed.find((p) => p.projectId === 'proj_1')?.name).toBe('Myco');
    sqlite.run(`UPDATE projects SET archived_at = ?, archived_by = 'mem_x' WHERE project_id = 'proj_2'`, [NOW]);
    expect((await patch('/api/projects/proj_2', { name: 'Old' })).status).toBe(200);
    expect((await patch('/api/projects/proj_9', { name: 'Nobody' })).status).toBe(404);
    expect((await patch('/api/projects/proj_1', { name: '' })).status).toBe(400);
    expect((await patch('/api/projects/proj_1', { name: 'x'.repeat(201) })).status).toBe(400);
    expect((await patch('/api/projects/proj_1', { name: 7 })).status).toBe(400);
    expect((await patch('/api/projects/proj_1', 'nope')).status).toBe(400);
    expect(listed.find((p) => p.projectId === 'proj_1')?.name).toBe('Myco');
  });

  it('uses the same session words in the list, detail, family and activity feeds', async () => {
    const { get, session, sqlite } = await harness();
    session('proj_1', 's_t', NOW + 1, { agent: 'claude-code' });
    session('proj_1', 'abcdef12-unnamed', NOW + 3);
    session('proj_1', 's_orphan', NOW + 4);
    sqlite.run(`UPDATE sessions SET launch_parent_session_id = CASE session_id WHEN 's_orphan' THEN 's_gone' ELSE 's_t' END WHERE session_id IN ('abcdef12-unnamed','s_orphan')`);
    session('proj_1', 's_p', NOW + 2, { agent: 'codex' });
    sqlite.run(`UPDATE sessions SET title = 'Titled by the model' WHERE session_id = 's_t'`);
    sqlite.run(`INSERT INTO session_documents (project_id, session_id, state, generation, first_prompt, updated_at)
                VALUES ('proj_1','s_p','live',1,'Fix the flaky test',?)`, [NOW + 2]);
    const feed = (await get('/api/projects/proj_1/activity')).body.items as { id: string; summary: string }[];
    const rows = (await get('/api/projects/proj_1/sessions')).body.rows as { sessionId: string; label: string }[];
    const labels = Object.fromEntries(rows.map((r) => [r.sessionId, r.label]));
    // A launched session reads by its launcher, never by the launcher's hand-over; a launcher not held here is the marker.
    expect(labels).toEqual({ s_t: 'Titled by the model', s_p: 'Fix the flaky test', 'abcdef12-unnamed': 'Launched by Titled by the model', s_orphan: 'Launched by a session not in this Project' });
    expect((await get('/api/projects/proj_1/sessions/abcdef12-unnamed')).body).toMatchObject({ session: { label: 'Launched by Titled by the model' } });
    expect((await get('/api/projects/proj_1/sessions/s_t/family')).body).toMatchObject({ session: { label: 'Titled by the model' }, children: [{ session: { sessionId: 'abcdef12-unnamed', label: 'Launched by Titled by the model' } }] });
    expect(feed.map((i) => [i.id, i.summary])).toEqual([['s_orphan', 'Launched by a session not in this Project'], ['abcdef12-unnamed', 'Launched by Titled by the model'], ['s_p', 'Fix the flaky test'], ['s_t', 'Titled by the model']]);
  });
});

describe('a session\'s family', () => {
  async function family() {
    const h = await harness();
    /** A session of `project` started at `NOW + at`, with its relations as its records name them. */
    const add = (project: string, id: string, at: number, over: { launch?: string; continues?: string; reason?: string; title?: string; endedAt?: number } = {}) => {
      h.session(project, id, NOW + at, { agent: 'claude-code', endedAt: over.endedAt });
      h.sqlite.run(`UPDATE sessions SET launch_parent_session_id = ?, parent_session_id = ?, parent_reason = ?, title = ? WHERE project_id = ? AND session_id = ?`,
        [over.launch ?? null, over.continues ?? null, over.reason ?? null, over.title ?? `Session ${id}`, project, id]);
    };
    const read = async (id: string, query = '', project = 'proj_1') => {
      const { status, body } = await h.get(`/api/projects/${project}/sessions/${encodeURIComponent(id)}/family${query}`);
      expect(status).toBe(200);
      return body as unknown as SessionFamily;
    };
    /** The family in short: who it names, the chain above it and why it stops, and its children with how they stand to it. */
    const shape = (f: SessionFamily) => ({
      startedBy: f.startedBy, continues: f.continues, end: f.chainEnd,
      chain: f.chain.map((step) => `${step.relation}:${step.session.sessionId}`),
      children: f.children.map((child) => `${child.relation}:${child.session.sessionId}`),
    });
    return { ...h, add, read, shape };
  }
  const named = (sessionId: string) => ({ outside: false, sessionId });

  it('reads three generations over both columns: the chain above, each parent\'s children in start order, and the times its own page gives', async () => {
    const { add, read, shape, ...h } = await family();
    add('proj_1', 'root', 0, { endedAt: NOW + 100 });
    add('proj_1', 'worker', 10, { launch: 'root', endedAt: NOW + 50 });
    add('proj_1', 'reviewer', 20, { launch: 'root' });
    add('proj_1', 'fixer', 30, { launch: 'worker' });
    add('proj_1', 'worker-2', 51, { launch: 'root', continues: 'worker', reason: 'compact continuation' });
    add('proj_1', 'unrelated', 5);
    expect(shape(await read('fixer'))).toEqual({ startedBy: named('worker'), continues: null, end: 'root', chain: ['started_by:worker', 'started_by:root'], children: [] });
    expect(shape(await read('worker'))).toEqual({ startedBy: named('root'), continues: null, end: 'root', chain: ['started_by:root'], children: ['started_by:fixer', 'continues:worker-2'] });
    const root = await read('root');
    expect(shape(root)).toEqual({ startedBy: null, continues: null, end: 'root', chain: [], children: ['started_by:worker', 'started_by:reviewer', 'started_by:worker-2'] });
    // worker-2 was started by root and continues worker: it names each, its chain follows who started it, the session it
    // continues is answered beside the chain, and that session's children can be read through it.
    const worker2 = await read('worker-2');
    expect(shape(worker2)).toEqual({ startedBy: named('root'), continues: named('worker'), end: 'root', chain: ['started_by:root'], children: [] });
    expect(worker2.continued).toMatchObject({ sessionId: 'worker', label: 'Session worker' });
    expect(shape(await read('worker-2', '?of=worker')).children).toEqual(['started_by:fixer']);
    expect((await read('worker')).continued).toBeNull();
    expect(root.session).toMatchObject({ label: 'Session root', startedAt: NOW, endedAt: NOW + 100 });
    // A session quiet past the idle close with no end sent ends where its own page says it does.
    const about = (await h.get('/api/projects/proj_1/sessions/reviewer')).body.session as { endedAt: number | null };
    expect(about.endedAt).toBe(NOW + 20);
    expect(root.children.find((child) => child.session.sessionId === 'reviewer')?.session.endedAt).toBe(about.endedAt);
    // Siblings are the lead's children, read through the session's own family: a session already in its chain, itself
    // included, is shown once, and a session outside its chain is refused.
    expect(shape(await read('fixer', '?of=worker')).children).toEqual(['continues:worker-2']);
    expect(shape(await read('fixer', '?of=root')).children).toEqual(['started_by:reviewer', 'started_by:worker-2']);
    expect((await h.get('/api/projects/proj_1/sessions/fixer/family?of=unrelated')).status).toBe(400);
  });

  it('answers a lead in another Project with the marker, naming nothing, and never reads another Project\'s sessions', async () => {
    const { add, read, shape } = await family();
    add('proj_2', 'orchestrator', 0);
    add('proj_2', 'stranger', 2, { launch: 'child' });
    add('proj_1', 'child', 1, { launch: 'orchestrator' });
    const child = await read('child');
    expect(shape(child)).toEqual({ startedBy: { outside: true }, continues: null, end: 'outside', chain: [], children: [] });
    expect(JSON.stringify(child)).not.toMatch(/orchestrator|stranger/);
    expect(shape(await read('orchestrator', '', 'proj_2'))).toEqual({ startedBy: null, continues: null, end: 'root', chain: [], children: [] });
    expect(shape(await read('stranger', '', 'proj_2')).startedBy).toEqual({ outside: true });
  });

  it('lists a child that names one parent through both columns once, and shows a loop once', async () => {
    const { add, read, shape } = await family();
    add('proj_1', 'R', 0);
    add('proj_1', 'C', 1, { launch: 'R', continues: 'R', reason: 'fork' });
    expect(shape(await read('R')).children).toEqual(['started_by:C']);
    expect(shape(await read('C'))).toEqual({ startedBy: named('R'), continues: named('R'), end: 'root', chain: ['started_by:R'], children: [] });
    add('proj_1', 'a', 2, { launch: 'b' });
    add('proj_1', 'b', 3, { continues: 'a' });
    add('proj_1', 'self', 4, { launch: 'self' });
    expect(shape(await read('a'))).toEqual({ startedBy: named('b'), continues: null, end: 'loop', chain: ['started_by:b'], children: [] });
    expect(shape(await read('self'))).toEqual({ startedBy: null, continues: null, end: 'root', chain: [], children: [] });
  });

  it('pages a parent\'s many children in one order, each once, with a cursor bound to its session', async () => {
    const { add, read, get } = await family();
    add('proj_1', 'hub', 0);
    for (let i = 0; i < 205; i++) add('proj_1', `spoke-${String(i).padStart(3, '0')}`, 1 + i, { launch: 'hub' });
    const seen: string[] = [];
    let first: SessionFamily | undefined;
    for (let cursor: string | null = null; ;) {
      const page = await read('hub', cursor === null ? '?limit=100' : `?limit=100&cursor=${encodeURIComponent(cursor)}`);
      first ??= page;
      seen.push(...page.children.map((child) => child.session.sessionId));
      if (page.cursor === null) break;
      cursor = page.cursor;
    }
    expect(seen).toEqual(Array.from({ length: 205 }, (_, i) => `spoke-${String(i).padStart(3, '0')}`));
    expect((await get(`/api/projects/proj_1/sessions/spoke-000/family?cursor=${encodeURIComponent(first!.cursor!)}`)).status).toBe(400);
    expect((await get('/api/projects/proj_1/sessions/hub/family?cursor=not-a-cursor')).status).toBe(400);
  });

  it('keeps a surviving child\'s start fact when its lead is deleted and answers it with the marker, as for a lead never captured', async () => {
    const { add, read, shape, sqlite, db } = await family();
    add('proj_1', 'grandparent', 0);
    add('proj_1', 'middle', 1, { launch: 'grandparent', continues: 'grandparent', reason: 'fork' });
    add('proj_1', 'child', 2, { launch: 'middle' });
    add('proj_1', 'orphan', 3, { launch: 'never-captured' });
    expect((await tombstoneSession({ db }, { projectId: 'proj_1' }, 'middle', 'owner', NOW)).applied).toBe(true);
    const parents = (id: string) => sqlite.query('SELECT parent_session_id, parent_reason, launch_parent_session_id FROM sessions WHERE project_id = ? AND session_id = ?').get('proj_1', id);
    expect(parents('middle')).toEqual({ parent_session_id: null, parent_reason: null, launch_parent_session_id: null });
    expect(parents('child')).toEqual({ parent_session_id: null, parent_reason: null, launch_parent_session_id: 'middle' });
    const child = await read('child');
    expect(shape(child)).toEqual(shape(await read('orphan')));
    expect(shape(child)).toEqual({ startedBy: { outside: true }, continues: null, end: 'outside', chain: [], children: [] });
    expect(JSON.stringify(child)).not.toContain('middle');
    expect(shape(await read('grandparent')).children).toEqual([]);
  });

  it('leaves out a deleted child and answers 404 for a session the Project does not hold', async () => {
    const { add, read, shape, sqlite, get } = await family();
    add('proj_1', 'parent', 0);
    add('proj_1', 'kept', 1, { launch: 'parent' });
    add('proj_1', 'deleted', 2, { launch: 'parent' });
    sqlite.run(`INSERT INTO session_tombstones (project_id, session_id, created_at, created_by) VALUES ('proj_1', 'deleted', ?, 'owner')`, [NOW]);
    expect(shape(await read('parent')).children).toEqual(['started_by:kept']);
    expect((await get('/api/projects/proj_1/sessions/absent/family')).status).toBe(404);
    expect((await get('/api/projects/proj_2/sessions/parent/family')).status).toBe(404);
    expect((await get('/api/projects/proj_1/sessions/deleted/family')).status).toBe(404);
  });
});

describe('a session\'s reported artifacts', () => {
  it('serves only the addressed Project\'s reports for a session id two Projects share, and 404 for a session the Project does not hold', async () => {
    const h = await harness();
    const { token } = await issueMemberToken(h.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    let event = 1;
    for (const [project, sessionId] of [['proj_1', 's_shared'], ['proj_2', 's_shared'], ['proj_2', 's_only_2']]) {
      const res = await worker.fetch(memberPost(token, envelope({ eventId: uuid(event++), sessionId, kind: 'session.start', payload: { agent: 'codex', startedAt: 1_000 } }), '/events', { [PROJECT_HEADER]: project }), h.env);
      expect(res.status).toBe(200);
    }
    const report = (projectId: string, sessionId: string, artifactId: string) => reportSessionArtifact(h.db, { projectId }, {
      sessionId, kind: 'issue', artifactId, url: `https://github.com/o/r/issues/${artifactId}`, author: 'mem_machine_1', reportedAt: NOW,
    });
    expect((await report('proj_1', 's_shared', '1')).outcome).toBe('created');
    expect((await report('proj_2', 's_shared', '2')).outcome).toBe('created');
    expect((await report('proj_2', 's_only_2', '3')).outcome).toBe('created');

    const page = await h.get('/api/projects/proj_1/sessions/s_shared/artifacts');
    expect({ status: page.status, ids: (page.body.rows as Array<{ artifactId: string }>).map((row) => row.artifactId), cursor: page.body.cursor })
      .toEqual({ status: 200, ids: ['1'], cursor: null });
    expect((await h.get('/api/projects/proj_1/sessions/s_only_2/artifacts')).status).toBe(404);
  });
});
