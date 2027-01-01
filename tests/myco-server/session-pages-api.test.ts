/**
 * The project home and the session pages: one feed, newest first, and nothing of a Project, a machine or a parent session
 * the reader may not see.
 */
import { enterProjects, seedProjects } from './helpers/projects.js';
import { describe, expect, it } from 'bun:test';
import { envelope, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { reportSessionArtifact } from '@myco-server-worker/core/session-artifacts.js';
import { asOwner, asOwnerPatch, asOwnerPost, MEMBER_SUB, OWNER_ENV } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';
import { OUTSIDE_SESSION_WORDS } from '@goondocks/myco-shared/session-family';
import { FAMILY_REFUSALS, FAMILY_THREADS_SHOWN, newestRelatedSessions, type SessionFamily } from '@myco-server-worker/read/lineage.js';
import { reconcileTelemetry } from '@myco-server-worker/core/telemetry-matching.js';
import { telemetryBatch, telemetrySpan } from './helpers/telemetry.js';
import { tombstoneSession } from './helpers/session-deletion.js';

const NOW = 1_700_000_000_000;

async function harness() {
  const fixture = sqliteEnv(), env = { ...fixture.env, ...OWNER_ENV }, sqlite = fixture.sqlite;
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, ?)`, [NOW]);
  const session = (project: string, id: string, at: number, over: { agent?: string; branch?: string; endedAt?: number } = {}) =>
    sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at) VALUES (1, ?, ?, 'm1', 'tok_1', ?, ?, ?, ?, ?, ?)`, [project, id, at, at, over.agent ?? null, over.branch ?? null, at, over.endedAt ?? null]);
  const run = (project: string, id: string, at: number | null, task: string | null, status = 'completed') =>
    sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES (?, ?, 'agent_1', ?, ?, ?)`, [project, id, task, status, at]);
  const spore = (project: string, id: string, at: number, status: string) =>
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, created_at) VALUES (?, ?, 'agent_1', 'gotcha', ?, ?, ?)`, [project, id, status, `body of ${id}`, at]);
  const readJson = async (req: Request) => { const res = await worker.fetch(req, env); return { status: res.status, body: await res.json() as Record<string, unknown> }; };
  const get = async (path: string, sub?: string) => readJson(await asOwner(fixture.db, path, sub));
  const patch = async (path: string, body: unknown) => readJson(await asOwnerPatch(fixture.db, path, body));
  return { ...fixture, sqlite, env, get, patch, session, run, spore };
}

const ids = (body: Record<string, unknown>): string[] => (body.items as { type: string; id: string }[]).map((i) => `${i.type}:${i.id}`);

describe('the project home', () => {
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
});

describe('the session pages', () => {
  it('carries the member behind a session through the list and the detail, and names the machine only to the member it belongs to', async () => {
    const { get, session, sqlite } = await harness();
    session('proj_1', 's1', NOW, { agent: 'claude-code', branch: 'main' });
    sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at) VALUES ('mem_a', 'chris', 1)`);
    sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at, label) VALUES ('m1', 'mem_a', 1, 'chris-laptop'), ('m_own', 'mem_machine_1', 1, 'studio')`);
    sqlite.run(`INSERT INTO member_credentials (purpose,id, member_id, token_hash, machine_id, runtime_label, runtime_kind, issued_at, expires_at, lineage_root, lineage_started_at)
                VALUES ('person','tok_1', 'mem_a', 'h', 'm1', 'laptop', 'host', 1, 99, 'tok_1', 1), ('person','tok_own', 'mem_machine_1', 'h2', 'm_own', 'studio-host', 'host', 1, ?, 'tok_own', 1)`, [NOW * 2]);
    sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, started_at) VALUES (1, 'proj_1', 's_own', 'm_own', 'tok_own', ?, ?, ?)`, [NOW - 1, NOW - 1, NOW - 1]);
    const list = (await get('/api/projects/proj_1/sessions')).body.rows as Record<string, unknown>[];
    const across = (await get('/api/sessions')).body.rows as Record<string, unknown>[];
    const detail = (await get('/api/projects/proj_1/sessions/s1')).body.session as Record<string, unknown>;
    const own = (await get('/api/projects/proj_1/sessions/s_own')).body.session as Record<string, unknown>;
    // Two members of one name are told apart by id; a name asks for both.
    sqlite.run("UPDATE members SET label='chris' WHERE id='mem_machine_1'");
    const of = async (member: string) => ((await get(`/api/sessions?member=${member}`)).body.rows as { sessionId: string }[]).map((r) => r.sessionId).sort();
    expect([await of('mem_a'), await of('mem_machine_1'), await of('chris')]).toEqual([['s1'], ['s_own'], ['s1', 's_own']]);
    // Another member's session names that member, and never the machine it came from.
    for (const row of [list.find((r) => r.sessionId === 's1')!, across.find((r) => r.sessionId === 's1')!, detail]) {
      expect([row.memberLabel, row.runtimeLabel, row.runtimeKind]).toEqual(['chris', null, 'host']);
    }
    // The viewer's own session names the machine by the name it holds.
    for (const row of [list.find((r) => r.sessionId === 's_own')!, across.find((r) => r.sessionId === 's_own')!, own]) expect(row.runtimeLabel).toBe('studio');
    for (const body of [list, across, detail, own]) expect(JSON.stringify(body)).not.toMatch(/chris-laptop|"laptop"/);
  });
});

describe('a session\'s family', () => {
  async function family() {
    const h = await harness();
    const add = (project: string, id: string, at: number, over: { launch?: string; continues?: string; reason?: string; title?: string; endedAt?: number } = {}) => {
      h.session(project, id, NOW + at, { agent: 'claude-code', endedAt: over.endedAt });
      h.sqlite.run(`UPDATE sessions SET launch_parent_session_id = ?, parent_session_id = ?, parent_reason = ?, title = ? WHERE project_id = ? AND session_id = ?`,
        [over.launch ?? null, over.continues ?? null, over.reason ?? null, over.title ?? `Session ${id}`, project, id]);
    };
    const read = async (id: string, query = '', project = 'proj_1') => { const r = await h.get(`/api/projects/${project}/sessions/${encodeURIComponent(id)}/family${query}`); expect(r.status).toBe(200); return r.body as unknown as SessionFamily; };
    const shape = (f: SessionFamily) => ({ startedBy: f.startedBy, continues: f.continues, end: f.chainEnd, chain: f.chain.map((s) => `${s.relation}:${s.session.sessionId}`), children: f.children.map((c) => `${c.relation}:${c.session.sessionId}`) });
    /** The reads of a person who is in `projects` and no other. */
    const reader = async (...projects: string[]) => {
      h.sqlite.run("UPDATE members SET github_id=?,role='member' WHERE id='mem_machine_2'", [MEMBER_SUB]);
      await enterProjects(h.db, 'mem_machine_2', ...projects);
      const { token } = await issueMemberToken(h.db, { memberId: 'mem_machine_2', machineId: 'm_reader' }, Date.now());
      const tool = async (args: Record<string, unknown>) => ((await (await worker.fetch(memberPost(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_sessions', arguments: args } }, '/mcp'), h.env)).json()) as { result: { structuredContent: { result: any } } }).result.structuredContent.result;
      return { tool, get: async (path: string) => { const answer = await h.get(path, MEMBER_SUB); expect([path, answer.status]).toEqual([path, 200]); return answer.body as any; } };
    };
    return { ...h, add, read, shape, reader };
  }

  it('keeps hidden-Project parents, children, threads and telemetry reports indistinguishable from absent ones across family, lists, headings and invocations', async () => {
    const runWorld = async (withHidden: boolean) => {
      const { add, get, sqlite, db, env, reader } = await family();
      const one = await reader('proj_1'), read = async (id: string, query = '') => await one.get(`/api/projects/proj_1/sessions/${id}/family${query}`) as SessionFamily;
      const now = Date.now(), bearer = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'm_bound' }, now);
      sqlite.run("UPDATE member_credentials SET rotates=0,purpose='sandbox',bound_project_id='proj_1',source_enrollment_id='enr_b' WHERE id=?", [bearer.tokenId]);
      const boundHttp = (path: string) => worker.fetch(new Request(`https://test.myco.local${path}`, { headers: { authorization: `Bearer ${bearer.token}`, 'cf-connecting-ip': '1.2.3.4' } }), env);
      const boundMcp = async (args: Record<string, unknown>) => ((await (await worker.fetch(memberPost(bearer.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_sessions', arguments: args } }, '/mcp'), env)).json()) as { result: { structuredContent: { result: unknown } } }).result.structuredContent.result;
      await enterProjects(db, 'mem_machine_1', 'proj_1', 'proj_2');
      const subEvent = (project: string, id: string, agentType: string, at: number) => sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) VALUES(?,?,'a_hub','tok_1','subagent.start','hook',?,'h',?,?)`, [project, id, JSON.stringify({ agentType }), at, at]);
      add('proj_1', 'a_lead', 1, { title: 'Lead in A' }); add('proj_1', 'a_by_ext', 2, { launch: 'ext_lead', title: '' });
      add('proj_1', 'a_cont_ext', 3, { continues: 'ext_prev', reason: 'compact' }); add('proj_1', 'a_both', 4, { launch: 'a_lead', continues: 'ext_prev', reason: 'fork' });
      add('proj_1', 'a_hub', 5, { title: 'Hub in A' }); add('proj_1', 'a_rep', 6, { title: 'Report target' }); add('proj_1', 'a_c1', 10, { launch: 'a_hub' }); add('proj_1', 'a_c2', 20, { continues: 'a_hub' });
      for (let i = 0; i < FAMILY_THREADS_SHOWN; i++) subEvent('proj_1', uuid(500 + i), 'helper', NOW + i);
      if (withHidden) {
        add('proj_2', 'ext_lead', 0, { title: 'Secret B Launcher' }); add('proj_2', 'ext_prev', 0, { title: 'Secret B Previous' });
        add('proj_2', 'b_c_launch', 1, { launch: 'a_hub' }); add('proj_2', 'b_c_cont', 2, { continues: 'a_hub' });
        add('proj_2', 'a_hub', 5, { title: 'Hidden same-id' }); add('proj_2', 'ext_report_child', 6, { title: 'Secret B Child' });
        subEvent('proj_2', uuid(600), 'secret-thread', NOW);
        sqlite.run(`INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,token_id,role,first_received_at,last_received_at,size) VALUES('proj_2','tr_secret','a_hub','m1','tok_1','subagent',?,?,10)`, [NOW, NOW]);
      }
      const { key } = await (await worker.fetch(await asOwnerPost(db, '/api/telemetry/keys', { label: 'sender' }), env)).json() as { key: string };
      const postTrace = (spans: ReturnType<typeof telemetrySpan>[]) => worker.fetch(new Request('https://test.myco.local/v1/traces', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' }, body: JSON.stringify(telemetryBatch(spans)) }), env);
      expect((await postTrace([telemetrySpan(1, { trace: 1, conversation: 'a_rep', at: now }), telemetrySpan(2, { trace: 1, parent: 1, conversation: 'ext_report_child', operation: 'invoke_agent', at: now + 1 })])).status).toBe(200);
      expect((await postTrace([telemetrySpan(3, { trace: 2, conversation: 'ext_lead', at: now }), telemetrySpan(4, { trace: 2, parent: 3, conversation: 'a_rep', operation: 'invoke_agent', at: now + 2 })])).status).toBe(200);
      await reconcileTelemetry(db, now);
      const acrossRows = async (q: string) => ((await one.get(`/api/sessions${q}`)).rows as Array<{ projectId: string; sessionId: string; startedBy: unknown; continues: unknown; label: string }>).map(({ projectId, sessionId, startedBy, continues, label }) => ({ projectId, sessionId, startedBy, continues, label }));
      const hiddenControl = withHidden ? ((await get('/api/projects/proj_2/sessions/ext_report_child/invocations')).body.rows as unknown[]).length : 0;
      const snap = {
        byExt: await read('a_by_ext'), contExt: await read('a_cont_ext'), both: await read('a_both'), hub: await read('a_hub', '?limit=2'), rep: await read('a_rep'),
        mcpCont: await boundMcp({ project: 'proj_1', op: 'get', id: 'a_cont_ext', collection: 'family' }),
        mcpHidden: await boundMcp({ project: 'proj_2', op: 'get', id: 'ext_lead', collection: 'family' }),
        ofOutside: (await get('/api/projects/proj_1/sessions/a_cont_ext/family?of=ext_prev', MEMBER_SUB)).status,
        detail: [await one.get('/api/projects/proj_1/sessions/a_by_ext'), await one.get('/api/projects/proj_1/sessions/a_cont_ext')].map((r) => r.session),
        activity: ((await one.get('/api/projects/proj_1/activity')).items as Array<{ id: string; summary: string }>).find((i) => i.id === 'a_by_ext')?.summary,
        scopedAcross: await acrossRows('?project=proj_1'),
        across: await acrossRows(''),
        boundAcrossStatus: (await boundHttp('/api/sessions')).status,
        related: [await newestRelatedSessions(db, { projectId: 'proj_1' }, 'a_hub', 4), await newestRelatedSessions(db, { projectId: 'proj_1' }, 'a_cont_ext', 4)],
        invocations: ((await one.get('/api/projects/proj_1/sessions/a_rep/invocations')).rows as Array<{ spanId: string; keyLabel: string; matchedBy: string }>).map(({ spanId, keyLabel, matchedBy }) => ({ spanId, keyLabel, matchedBy })),
      };
      sqlite.close();
      return { snap, hiddenControl };
    };
    const [w0, w1] = [await runWorld(false), await runWorld(true)];
    expect([w1.hiddenControl, w1.snap]).toEqual([1, w0.snap]);
    expect([w1.snap.contExt.continues, w1.snap.contExt.chainEnd, w1.snap.contExt.chainEndRelation, w1.snap.ofOutside, w1.snap.mcpCont]).toEqual([{ outside: true }, 'outside', 'continues', 400, w1.snap.contExt]);
    expect([w1.snap.both.continues, w1.snap.both.continued, w1.snap.byExt.session.label, w1.snap.activity]).toEqual([{ outside: true }, null, `Launched by ${OUTSIDE_SESSION_WORDS}`, `Launched by ${OUTSIDE_SESSION_WORDS}`]);
    expect([w1.snap.hub.children.map((c) => c.session.sessionId), w1.snap.hub.cursor, w1.snap.hub.threads?.rows.length, w1.snap.hub.threads?.more]).toEqual([['a_c1', 'a_c2'], null, FAMILY_THREADS_SHOWN, false]);
    expect([w1.snap.scopedAcross.every((r) => r.projectId === 'proj_1'), w1.snap.across, w1.snap.boundAcrossStatus, w1.snap.mcpHidden, w1.snap.invocations.length]).toEqual([true, w1.snap.scopedAcross, 401, { ok: false, code: 'invalid_input', error: 'Project not found' }, 1]);
    expect(JSON.stringify(w1.snap)).not.toMatch(/Secret B|b_c_launch|b_c_cont|ext_lead|ext_prev|ext_report_child|secret-thread|tr_secret/);
  });

  it('names a related session in another Project to a reader of both, on every page and by the tool, and a third Project they are not in changes nothing', async () => {
    const world = async (hidden: boolean) => {
      const { add, db, reader } = await family();
      await seedProjects(db, 'proj_3');
      const both = await reader('proj_1', 'proj_2');
      add('proj_1', 'root', 0, { title: 'Root in 1' });
      add('proj_2', 'lead', 1, { launch: 'root', title: 'Lead in 2' });
      add('proj_1', 'worker', 2, { launch: 'lead', title: '' });
      add('proj_1', 'next', 3, { continues: 'lead', reason: 'compact' });
      add('proj_2', 'beside', 3, { launch: 'lead' });
      add('proj_2', 'twin', 4); add('proj_1', 'twin', 4); add('proj_1', 'of_twin', 5, { launch: 'twin' });
      add('proj_1', 'last', 6, { launch: 'lead' });
      if (hidden) {
        for (const id of ['root', 'lead', 'worker', 'twin']) add('proj_3', id, 0, { title: 'Secret' });
        add('proj_3', 'secret_child', 2, { launch: 'lead' });
      }
      const page = (project: string, id: string, query = '') => both.get(`/api/projects/${project}/sessions/${id}/family${query}`) as Promise<SessionFamily>;
      const lead = await page('proj_2', 'lead', '?limit=2');
      const snap = {
        worker: await page('proj_1', 'worker'), next: await page('proj_1', 'next'), lead,
        rest: await page('proj_2', 'lead', `?limit=2&cursor=${encodeURIComponent(lead.cursor!)}`),
        siblings: await page('proj_1', 'worker', '?of=lead'), root: await page('proj_1', 'root'), ofTwin: await page('proj_1', 'of_twin'),
        tool: await both.tool({ project: 'proj_1', op: 'get', id: 'worker', collection: 'family' }),
        summary: await both.tool({ project: 'proj_1', op: 'get', id: 'next' }),
        listed: await both.tool({ project: 'proj_1', op: 'list' }),
        rows: (await both.get('/api/projects/proj_1/sessions')).rows, across: (await both.get('/api/sessions')).rows, scoped: (await both.get('/api/sessions?project=proj_1')).rows,
        detail: (await both.get('/api/projects/proj_1/sessions/next')).session,
        activity: (await both.get('/api/projects/proj_1/activity')).items,
      };
      return JSON.parse(JSON.stringify(snap)) as typeof snap;
    };
    const seen = await world(false);
    expect(await world(true)).toEqual(seen);
    const named = (projectId: string, sessionId: string) => ({ outside: false, projectId, sessionId });
    const where = (one: { session: { projectId: string; sessionId: string; projectName: string | null } }) => [one.session.projectId, one.session.sessionId, one.session.projectName];
    expect([seen.worker.startedBy, seen.worker.chain.map(where), seen.worker.chainEnd, seen.worker.session.label]).toEqual(
      [named('proj_2', 'lead'), [['proj_2', 'lead', 'b'], ['proj_1', 'root', null]], 'root', 'Launched by Lead in 2']);
    expect(seen.tool).toEqual(seen.worker);
    expect([seen.next.continues, seen.detail.continues, seen.detail.parentReason, seen.summary.continues]).toEqual([named('proj_2', 'lead'), named('proj_2', 'lead'), 'compact', named('proj_2', 'lead')]);
    expect([...seen.lead.children, ...seen.rest.children].map(where)).toEqual([['proj_1', 'worker', 'a'], ['proj_2', 'beside', null], ['proj_1', 'next', 'a'], ['proj_1', 'last', 'a']]);
    expect(seen.rest.cursor).toBeNull();
    expect(seen.siblings.children.map((child) => child.session.sessionId)).toEqual(['beside', 'next', 'last']);
    expect(seen.root.children.map(where)).toEqual([['proj_2', 'lead', 'b']]);
    // The same id here and there is the one in the session's own Project.
    expect([seen.ofTwin.startedBy, seen.ofTwin.chain.map(where)]).toEqual([named('proj_1', 'twin'), [['proj_1', 'twin', null]]]);
    for (const rows of [seen.rows, seen.across, seen.scoped]) {
      const row = rows.find((one: { sessionId: string }) => one.sessionId === 'worker');
      expect([row.startedBy, row.label]).toEqual([named('proj_2', 'lead'), 'Launched by Lead in 2']);
    }
    expect(seen.listed.sessions.find((one: { id: string }) => one.id === 'worker').started_by).toEqual(named('proj_2', 'lead'));
    expect(seen.activity.find((one: { id: string }) => one.id === 'worker').summary).toBe('Launched by Lead in 2');
  });

  it('tells two sessions of one family apart where they share an id in two Projects', async () => {
    const { add, reader } = await family();
    const both = await reader('proj_1', 'proj_2');
    const read = async (id: string, query = '') => await both.get(`/api/projects/proj_1/sessions/${id}/family${query}`) as SessionFamily;
    const where = ({ session }: { session: { projectId: string; sessionId: string } }) => `${session.projectId}/${session.sessionId}`;
    add('proj_2', 'same', 0); add('proj_2', 'between', 1, { launch: 'same' }); add('proj_1', 'same', 2, { launch: 'between' });
    const same = await read('same');
    expect([same.chain.map(where), same.chainEnd]).toEqual([['proj_2/between', 'proj_2/same'], 'root']);
    // Started from a chain that holds the id of the session it continues.
    add('proj_1', 'anchor', 3, { launch: 'between', continues: 'same' });
    add('proj_1', 'after', 4, { continues: 'same' });
    const anchor = await read('anchor');
    expect([anchor.chain.map(where), anchor.continued && where({ session: anchor.continued })]).toEqual([['proj_2/between', 'proj_2/same'], 'proj_1/same']);
    expect((await read('same', '?of=same')).children.map(where)).toEqual(['proj_1/anchor', 'proj_1/after']);
  });

  it('guesses between no two Projects a reader is in, and follows a start that arrives late', async () => {
    const { add, sqlite, db, reader, get } = await family();
    await seedProjects(db, 'proj_3');
    const all = await reader('proj_1', 'proj_2', 'proj_3');
    add('proj_1', 'worker', 2, { launch: 'lead' });
    add('proj_2', 'lead', 1);
    const read = async (project: string, id: string) => await all.get(`/api/projects/${project}/sessions/${id}/family`) as SessionFamily;
    const ends = async () => [(await read('proj_1', 'worker')).startedBy, (await read('proj_2', 'lead')).children.map((child) => child.session.sessionId)];
    expect(await ends()).toEqual([{ outside: false, projectId: 'proj_2', sessionId: 'lead' }, ['worker']]);
    // Another of theirs holds the id too: neither end says which is meant.
    add('proj_3', 'lead', 1);
    expect(await ends()).toEqual([{ outside: true }, []]);
    sqlite.run("DELETE FROM sessions WHERE project_id='proj_3' AND session_id='lead'");
    expect(await ends()).toEqual([{ outside: false, projectId: 'proj_2', sessionId: 'lead' }, ['worker']]);
    // A page of the other Project's session goes on for that one alone.
    add('proj_1', 'next', 3, { launch: 'lead' });
    const siblings = '/api/projects/proj_1/sessions/worker/family?of=lead&limit=1';
    add('proj_1', 'last', 4, { launch: 'lead' });
    const { cursor } = await all.get(siblings) as SessionFamily;
    expect(cursor).not.toBeNull();
    add('proj_1', 'lead', 1);
    const old = await get(`${siblings}&cursor=${encodeURIComponent(cursor!)}`, MEMBER_SUB);
    expect([old.status, JSON.stringify(old.body).includes(FAMILY_REFUSALS.invalid_cursor)]).toEqual([400, true]);
    sqlite.run("DELETE FROM sessions WHERE project_id='proj_1' AND session_id IN ('lead','next','last')");
    // The earlier start names nobody.
    sqlite.run("UPDATE sessions SET launch_parent_session_id=NULL WHERE project_id='proj_1' AND session_id='worker'");
    expect(await ends()).toEqual([null, []]);
  });

  it('clears a deleted session\'s words, keeps a surviving child\'s start fact, hides deleted children, and answers 404 for absent sessions', async () => {
    const { add, read, shape, sqlite, db, get } = await family();
    add('proj_1', 'grandparent', 0);
    add('proj_1', 'middle', 1, { launch: 'grandparent', continues: 'grandparent', reason: 'fork' });
    add('proj_1', 'child', 2, { launch: 'middle' });
    add('proj_1', 'kept', 3, { launch: 'grandparent' });
    sqlite.run("UPDATE sessions SET title='What they asked',summary='What they said' WHERE project_id='proj_1' AND session_id='middle'");
    expect((await tombstoneSession({ db }, { projectId: 'proj_1' }, 'middle', 'owner', NOW)).applied).toBe(true);
    expect(sqlite.query("SELECT title,summary FROM sessions WHERE project_id='proj_1' AND session_id='middle'").get()).toEqual({ title: null, summary: null });
    const parents = (id: string) => sqlite.query('SELECT parent_session_id, parent_reason, launch_parent_session_id FROM sessions WHERE project_id = ? AND session_id = ?').get('proj_1', id);
    expect([parents('middle'), parents('child')]).toEqual([
      { parent_session_id: null, parent_reason: null, launch_parent_session_id: null },
      { parent_session_id: null, parent_reason: null, launch_parent_session_id: 'middle' },
    ]);
    expect([shape(await read('child')), shape(await read('grandparent')).children]).toEqual([
      { startedBy: { outside: true }, continues: null, end: 'outside', chain: [], children: [] }, ['started_by:kept'],
    ]);
    expect(await Promise.all(['/api/projects/proj_1/sessions/absent/family', '/api/projects/proj_2/sessions/grandparent/family', '/api/projects/proj_1/sessions/middle/family'].map(async (p) => (await get(p)).status))).toEqual([404, 404, 404]);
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
