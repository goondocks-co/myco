/**
 * Sessions, spores and plans read across Projects (`/api/sessions`, `/api/spores`, `/api/plans`).
 *
 * Naming no Project covers every Project that accepts capture; naming some covers exactly those, and a name the
 * caller may not see answers 404 as the per-Project twin does. Each list pages as its twin pages, carries each row's
 * Project, and a member who is not an admin reads all three.
 */
import { describe, expect, it } from 'bun:test';
import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';
import { MAX_NAMED_PROJECTS } from '@myco-server-worker/read/scope.js';

const NOW = 1_700_000_000_000;

async function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  const { sqlite } = fixture;
  sqlite.run(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_3', 'c', 0)`);
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, ?)`, [NOW]);
  const session = (project: string, id: string, at: number, agent: string | null = 'claude-code') =>
    sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, started_at)
                VALUES (1, ?, ?, 'm1', 'tok_1', ?, ?, ?, ?)`, [project, id, at, at, agent, at]);
  const spore = (project: string, id: string, at: number, type = 'gotcha') =>
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, created_at) VALUES (?, ?, 'agent_1', ?, 'active', ?, ?)`, [project, id, type, `body of ${id}`, at]);
  const plan = (project: string, key: string, at: number, status = 'active') =>
    sqlite.run(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, content_hash, status, title, content, created_at, updated_at, token_id, received_at)
                VALUES (?, ?, 's', ?, 'm1', 'h', ?, ?, '- [ ] a', ?, ?, 'tok_1', ?)`, [project, key, `ev_${key}`, status, `plan ${key}`, at, at, at]);
  const get = async (path: string, sub?: string) => {
    const res = await worker.fetch(new Request(`https://s${path}`, { headers: { cookie: await ownerCookie(fixture.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4' } }), env);
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  /** A list tool's answer, called with a machine credential of the Deployment's member. */
  const tool = async (name: string, input: Record<string, unknown>) => {
    const { token } = await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'm9' }, Date.now());
    const res = await worker.fetch(new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(token, {}),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }) }), env);
    return JSON.parse((await res.json() as any).result.content[0].text);
  };
  return { sqlite, session, spore, plan, get, tool };
}

describe('the session list across Projects', () => {
  it('covers every Project that accepts capture when none is named, newest first, each row with its Project', async () => {
    const { sqlite, session, get } = await harness();
    session('proj_1', 's_a', NOW + 1);
    session('proj_2', 's_b', NOW + 3);
    session('proj_3', 's_c', NOW + 2);
    sqlite.run(`UPDATE projects SET archived_at = ?, archived_by = 'mem_machine_1' WHERE project_id = 'proj_3'`, [NOW]);
    const { status, body } = await get('/api/sessions');
    expect(status).toBe(200);
    expect(body.rows.map((r: any) => [r.projectId, r.sessionId])).toEqual([['proj_2', 's_b'], ['proj_1', 's_a']]);
    expect(body.rows[0]).toMatchObject({ promptCount: 0, toolCallCount: 0, agent: 'claude-code' });
  });

  it('covers exactly the Projects named, archived or not, and answers 404 for a name that is not a Project', async () => {
    const { sqlite, session, get } = await harness();
    session('proj_1', 's_a', NOW + 1);
    session('proj_2', 's_b', NOW + 2);
    session('proj_3', 's_c', NOW + 3);
    sqlite.run(`UPDATE projects SET archived_at = ?, archived_by = 'mem_machine_1' WHERE project_id = 'proj_3'`, [NOW]);
    expect((await get('/api/sessions?project=proj_1&project=proj_3')).body.rows.map((r: any) => r.sessionId)).toEqual(['s_c', 's_a']);
    expect((await get('/api/sessions?project=proj_1&project=absent')).status).toBe(404);
  });

  it('takes exactly as many Projects as a read may name, and refuses one more', async () => {
    const { sqlite, session, get } = await harness();
    const names = Array.from({ length: MAX_NAMED_PROJECTS + 1 }, (_, i) => `proj_n${i}`);
    for (const name of names) sqlite.run(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, 0)`, [name, name]);
    session(names[0]!, 's_first', NOW);
    const query = (count: number) => names.slice(0, count).map((n) => `project=${n}`).join('&');
    const most = await get(`/api/sessions?${query(MAX_NAMED_PROJECTS)}`);
    expect(most.status).toBe(200);
    expect(most.body.rows.map((r: any) => r.sessionId)).toEqual(['s_first']);
    expect((await get(`/api/sessions?${query(MAX_NAMED_PROJECTS + 1)}`)).status).toBe(400);
    // A name repeated is one Project.
    expect((await get(`/api/sessions?${query(MAX_NAMED_PROJECTS)}&project=${names[0]}`)).status).toBe(200);
  });

  it('keeps sessions from a start instant on, and of one agent', async () => {
    const { session, get } = await harness();
    session('proj_1', 's_old', NOW - 10);
    session('proj_1', 's_new', NOW + 1, 'codex');
    session('proj_2', 's_edge', NOW, 'claude-code');
    expect((await get(`/api/sessions?since=${NOW}`)).body.rows.map((r: any) => r.sessionId)).toEqual(['s_new', 's_edge']);
    expect((await get(`/api/sessions?since=${NOW}&agent=codex`)).body.rows.map((r: any) => r.sessionId)).toEqual(['s_new']);
    expect((await get('/api/sessions?agent=claude-code')).body.rows.map((r: any) => r.sessionId)).toEqual(['s_edge', 's_old']);
    expect((await get('/api/sessions?since=yesterday')).status).toBe(400);
  });

  it('answers a member who is not an admin', async () => {
    const { sqlite, session, get } = await harness();
    seedMemberRoleAccount(sqlite);
    session('proj_1', 's_a', NOW);
    const answered = await get('/api/sessions', MEMBER_SUB);
    expect(answered.status).toBe(200);
    expect(answered.body.rows.map((r: any) => r.sessionId)).toEqual(['s_a']);
  });
});

describe('the spore list across Projects', () => {
  it('lists newest first with each row\'s Project, and carries facets on the first page only', async () => {
    const { spore, get } = await harness();
    spore('proj_1', 'sp1', NOW + 1, 'gotcha');
    spore('proj_2', 'sp2', NOW + 2, 'decision');
    spore('proj_2', 'sp3', NOW + 3, 'gotcha');
    const first = await get('/api/spores?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.spores.map((s: any) => [s.projectId, s.id])).toEqual([['proj_2', 'sp3'], ['proj_2', 'sp2']]);
    expect(first.body.total).toBe(3);
    expect(first.body.facets).toEqual({ type: { gotcha: 2, decision: 1 }, project: { proj_1: 1, proj_2: 2 } });
    expect(first.body.hasMore).toBe(true);
    const second = await get(`/api/spores?limit=2&cursor=${encodeURIComponent(first.body.cursor)}`);
    expect({ ids: second.body.spores.map((s: any) => s.id), facets: second.body.facets, total: second.body.total, hasMore: second.body.hasMore })
      .toEqual({ ids: ['sp1'], facets: undefined, total: 3, hasMore: false });
  });

  it('counts each facet under every filter but its own', async () => {
    const { spore, get } = await harness();
    spore('proj_1', 'sp1', NOW + 1, 'gotcha');
    spore('proj_2', 'sp2', NOW + 2, 'decision');
    spore('proj_2', 'sp3', NOW + 3, 'gotcha');
    const { body } = await get('/api/spores?project=proj_2&type=gotcha');
    expect(body.spores.map((s: any) => s.id)).toEqual(['sp3']);
    expect(body.facets).toEqual({ type: { gotcha: 1, decision: 1 }, project: { proj_1: 1, proj_2: 1 } });
  });

  it('keeps spores written from the UTC day of a start instant on', async () => {
    const { spore, get } = await harness();
    const day = Math.floor(NOW / 86_400_000) * 86_400_000;
    spore('proj_1', 'sp_yesterday', day - 1);
    spore('proj_1', 'sp_old', NOW - 1);
    spore('proj_2', 'sp_edge', NOW);
    expect((await get(`/api/spores?since=${NOW}`)).body.spores.map((s: any) => s.id)).toEqual(['sp_edge', 'sp_old']);
  });
});

describe('the plan list across Projects', () => {
  it('lists newest edit first with each row\'s Project, filters by status and start, and pages by cursor', async () => {
    const { plan, get } = await harness();
    plan('proj_1', '00000000-0000-4000-8000-000000000001', NOW + 1);
    plan('proj_2', '00000000-0000-4000-8000-000000000002', NOW + 2, 'completed');
    plan('proj_3', '00000000-0000-4000-8000-000000000003', NOW + 3);
    const { status, body } = await get('/api/plans?limit=2');
    expect(status).toBe(200);
    expect(body.plans.map((p: any) => p.projectId)).toEqual(['proj_3', 'proj_2']);
    expect(body.plans[0]).toMatchObject({ progress: '0/1', tags: [] });
    const next = await get(`/api/plans?limit=2&cursor=${encodeURIComponent(body.cursor)}`);
    expect(next.body.plans.map((p: any) => p.projectId)).toEqual(['proj_1']);
    expect((await get('/api/plans?status=completed')).body.plans.map((p: any) => p.projectId)).toEqual(['proj_2']);
    expect((await get(`/api/plans?since=${NOW + 2}`)).body.plans.map((p: any) => p.projectId)).toEqual(['proj_3', 'proj_2']);
    expect((await get('/api/plans?status=bogus')).status).toBe(400);
  });

  it('covers only the Projects named, and pages past plans sharing the instant the page ends on', async () => {
    const { plan, get } = await harness();
    plan('proj_1', '00000000-0000-4000-8000-000000000001', NOW);
    plan('proj_2', '00000000-0000-4000-8000-000000000002', NOW);
    plan('proj_3', '00000000-0000-4000-8000-000000000003', NOW);
    plan('proj_2', '00000000-0000-4000-8000-000000000004', NOW - 1);
    expect((await get('/api/plans?project=proj_2&project=proj_3')).body.plans.map((p: any) => p.planKey.slice(-1))).toEqual(['3', '2', '4']);
    expect((await get('/api/plans?project=absent')).status).toBe(404);
    const first = await get('/api/plans?limit=2');
    expect(first.body.plans.map((p: any) => p.planKey.slice(-1))).toEqual(['3', '2']);
    const second = await get(`/api/plans?limit=2&cursor=${encodeURIComponent(first.body.cursor)}`);
    expect(second.body.plans.map((p: any) => p.planKey.slice(-1))).toEqual(['1', '4']);
  });
});

describe('a window of days: since inclusive, until exclusive', () => {
  it('lists the sessions started inside the window across Projects and in one Project, leaving out the one started exactly at until', async () => {
    const { session, get } = await harness();
    session('proj_1', 's_before', NOW - 1);
    session('proj_1', 's_start', NOW);
    session('proj_2', 's_last', NOW + 999);
    session('proj_1', 's_end', NOW + 1_000);
    const window = `since=${NOW}&until=${NOW + 1_000}`;
    expect((await get(`/api/sessions?${window}`)).body.rows.map((r: any) => r.sessionId)).toEqual(['s_last', 's_start']);
    expect((await get(`/api/projects/proj_1/sessions?${window}`)).body.rows.map((r: any) => r.sessionId)).toEqual(['s_start']);
    expect((await get(`/api/sessions?until=${NOW}`)).body.rows.map((r: any) => r.sessionId)).toEqual(['s_before']);
    expect((await get('/api/sessions?until=yesterday')).status).toBe(400);
    expect((await get('/api/projects/proj_1/sessions?until=-1')).status).toBe(400);
  });

  it('lists the spores written inside the window across Projects and in one Project, counting and faceting a window of whole UTC days', async () => {
    const { spore, get } = await harness();
    const DAY = 86_400_000;
    const day = Math.floor(NOW / DAY) * DAY;
    spore('proj_1', 'sp_before', NOW - 1);
    spore('proj_1', 'sp_start', NOW);
    spore('proj_2', 'sp_last', NOW + 999);
    spore('proj_1', 'sp_end', NOW + 1_000);
    spore('proj_2', 'sp_yesterday', day - 1);
    // A window inside a day widens to the whole UTC day it falls in: the page and its total read the same day.
    const window = `since=${NOW}&until=${NOW + 1_000}`;
    const across = await get(`/api/spores?${window}`);
    expect({ ids: across.body.spores.map((s: any) => s.id), total: across.body.total, facets: across.body.facets.project, window: across.body.window })
      .toEqual({ ids: ['sp_end', 'sp_last', 'sp_start', 'sp_before'], total: 4, facets: { proj_1: 3, proj_2: 1 }, window: { from: day, to: day + DAY } });
    const one = await get(`/api/projects/proj_1/spores?${window}`);
    expect({ ids: one.body.spores.map((s: any) => s.id), total: one.body.total }).toEqual({ ids: ['sp_end', 'sp_start', 'sp_before'], total: 3 });
    // An end at a day's first instant ends before that day.
    expect((await get(`/api/projects/proj_1/spores?until=${day}`)).body.total).toBe(0);
    expect((await get(`/api/spores?until=${day}`)).body.spores.map((s: any) => s.id)).toEqual(['sp_yesterday']);
    expect((await get('/api/spores?until=soon')).status).toBe(400);
    expect((await get('/api/projects/proj_1/spores?since=soon')).status).toBe(400);
  });
});

describe('an activity window: the sessions active in it, however long ago they started', () => {
  const DAY = 86_400_000;
  const TODAY = NOW;
  const today = `since=${TODAY}&until=${TODAY + DAY}&window=activity`;
  const yesterday = `since=${TODAY - DAY}&until=${TODAY}&window=activity`;
  async function activity() {
    const h = await harness();
    /** A session that started at `start`, last received an event at `last`, and ended at `end` when it has. */
    const ran = (project: string, id: string, start: number, last: number, end: number | null = null) =>
      h.sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, started_at, ended_at)
                    VALUES (1, ?, ?, 'm1', 'tok_1', ?, ?, 'claude-code', ?, ?)`, [project, id, start, last, start, end]);
    const ids = async (path: string) => {
      const { status, body } = await h.get(path);
      expect({ path, status }).toEqual({ path, status: 200 });
      return body.rows.map((r: any) => r.sessionId);
    };
    return { ...h, ran, ids };
  }

  it('lists a session active across midnight on both activity windows and yesterday alone by start', async () => {
    const { ran, ids, get } = await activity();
    ran('proj_1', 's_live', TODAY - DAY + 3_600_000, TODAY + 20 * 60_000);
    expect(await ids(`/api/sessions?${today}`)).toEqual(['s_live']);
    expect(await ids(`/api/sessions?${yesterday}`)).toEqual(['s_live']);
    expect(await ids(`/api/projects/proj_1/sessions?${today}`)).toEqual(['s_live']);
    expect(await ids(`/api/sessions?since=${TODAY}&until=${TODAY + DAY}`)).toEqual([]);
    const row = (await get(`/api/sessions?${today}`)).body.rows[0];
    expect({ startedAt: row.startedAt, endedAt: row.endedAt, lastReceivedAt: row.lastReceivedAt })
      .toEqual({ startedAt: TODAY - DAY + 3_600_000, endedAt: TODAY + 20 * 60_000, lastReceivedAt: TODAY + 20 * 60_000 });
  });

  it('admits an event exactly at since and an end exactly at since, and leaves out one a moment before', async () => {
    const { ran, ids } = await activity();
    ran('proj_1', 's_event_at_since', TODAY - DAY, TODAY);
    ran('proj_1', 's_event_before', TODAY - DAY + 1, TODAY - 1);
    ran('proj_2', 's_end_at_since', TODAY - DAY + 2, TODAY + 10, TODAY);
    ran('proj_2', 's_end_before', TODAY - DAY + 3, TODAY + 10, TODAY - 1);
    expect(await ids(`/api/sessions?${today}`)).toEqual(['s_end_at_since', 's_event_at_since']);
  });

  it('leaves out a session started exactly at until, and an old session received again after it ended', async () => {
    const { ran, ids } = await activity();
    ran('proj_1', 's_starts_at_until', TODAY + DAY, TODAY + DAY + 5);
    ran('proj_1', 's_starts_last', TODAY + DAY - 1, TODAY + DAY + 5);
    ran('proj_2', 's_imported', TODAY - 30 * DAY, TODAY + 60_000, TODAY - 30 * DAY + 3_600_000);
    expect(await ids(`/api/sessions?${today}`)).toEqual(['s_starts_last']);
  });

  it('judges an end by the transcript\'s own end: a transcript that ended 30 days ago is out, though the lifecycle ended it today', async () => {
    const { ran, ids, sqlite } = await activity();
    ran('proj_1', 's_transcript_ended', TODAY, TODAY + 60_000, TODAY + 60_000);
    ran('proj_1', 's_transcript_open', TODAY - DAY, TODAY + 60_000, TODAY + 60_000);
    sqlite.run(`UPDATE sessions SET occurred_started_at = ?, occurred_ended_at = ? WHERE session_id = 's_transcript_ended'`, [TODAY - 30 * DAY, TODAY - 30 * DAY + 3_600_000]);
    sqlite.run(`UPDATE sessions SET occurred_started_at = ? WHERE session_id = 's_transcript_open'`, [TODAY - 2 * DAY]);
    expect(await ids(`/api/sessions?${today}`)).toEqual(['s_transcript_open']);
    expect(await ids(`/api/sessions?since=${TODAY - 30 * DAY}&until=${TODAY - 29 * DAY}&window=activity`)).toEqual(['s_transcript_ended']);
  });

  it('orders by start, newest first, and pages across Projects with every session exactly once', async () => {
    const { ran, ids, get } = await activity();
    ran('proj_1', 's_a', TODAY - 2 * DAY, TODAY + 1);
    ran('proj_2', 's_b', TODAY + 5, TODAY + 6);
    ran('proj_1', 's_c', TODAY - 10, TODAY + 7);
    ran('proj_3', 's_d', TODAY + 1, TODAY + 2);
    expect(await ids(`/api/sessions?${today}`)).toEqual(['s_b', 's_d', 's_c', 's_a']);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { body } = await get(`/api/sessions?${today}&limit=1${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
      seen.push(...body.rows.map((r: any) => r.sessionId));
      cursor = body.cursor;
    } while (cursor !== null);
    expect(seen).toEqual(['s_b', 's_d', 's_c', 's_a']);
  });

  it('needs since, and takes only start or activity', async () => {
    const { get } = await activity();
    expect((await get(`/api/sessions?until=${TODAY}&window=activity`)).status).toBe(400);
    expect((await get(`/api/projects/proj_1/sessions?window=activity`)).status).toBe(400);
    expect((await get(`/api/sessions?since=${TODAY}&window=overlap`)).status).toBe(400);
    expect((await get(`/api/sessions?since=${TODAY}&window=start`)).status).toBe(200);
  });
});

describe('one statement for every caller', () => {
  it('narrows each Project before its page is cut, pages a tie across Projects once, and lists one Project alike on its route, the list and the tool', async () => {
    const { sqlite, session, spore, plan, get, tool } = await harness();
    // In each Project, two newer rows that do not match stand ahead of the one that does, at one instant and id in both.
    for (const p of ['proj_1', 'proj_2']) {
      session(p, 's_match', NOW, 'codex');
      spore(p, 'sp_match', NOW, 'decision');
      plan(p, 'k_live', NOW);
      for (const n of [1, 2]) { session(p, `s_new${n}`, NOW + n); spore(p, `sp_new${n}`, NOW + n); plan(p, `k_gone${n}`, NOW + n); }
      sqlite.run(`INSERT INTO session_tombstones (project_id, session_id, created_at, created_by) VALUES (?, 's_gone', ?, 'mem_machine_1')`, [p, NOW]);
    }
    sqlite.run(`UPDATE sessions SET branch = CASE session_id WHEN 's_match' THEN 'rare' ELSE 'main' END`);
    sqlite.run(`UPDATE plans SET session_id = 's_gone' WHERE plan_key LIKE 'k_gone%'`);
    const walk = async (path: string, list: string, id: string) => {
      const seen: string[] = [];
      for (let cursor: string | null = null, n = 0; n === 0 || cursor !== null; n++) {
        const { body } = await get(`${path}&limit=1${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
        seen.push(...body[list].map((row: any) => `${row.projectId}/${row[id]}`));
        cursor = body.cursor;
      }
      return seen;
    };
    expect(await walk('/api/sessions?agent=codex', 'rows', 'sessionId')).toEqual(['proj_2/s_match', 'proj_1/s_match']);
    expect(await walk('/api/sessions?branch=rare', 'rows', 'sessionId')).toEqual(['proj_2/s_match', 'proj_1/s_match']);
    expect(await walk('/api/spores?type=decision', 'spores', 'id')).toEqual(['proj_2/sp_match', 'proj_1/sp_match']);
    expect(await walk('/api/plans?since=0', 'plans', 'planKey')).toEqual(['proj_2/k_live', 'proj_1/k_live']);
    const ids = (rows: any[], id: string) => rows.map((row) => row[id] ?? row.id);
    for (const [route, list, id] of [['sessions', 'rows', 'sessionId'], ['spores', 'spores', 'id'], ['plans', 'plans', 'planKey']] as const) {
      const twin = ids((await get(`/api/projects/proj_1/${route}`)).body[list], id);
      expect({ route, named: ids((await get(`/api/${route}?project=proj_1`)).body[list], id), tool: ids(Object.values(await tool(`myco_${route}`, { op: 'list', project: 'proj_1' })).find(Array.isArray) as any[], id) })
        .toEqual({ route, named: twin, tool: twin });
    }
  });
});
