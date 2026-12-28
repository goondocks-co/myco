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
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';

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
  const walk = async (path: string, list: string, id: string) => {
    const seen: string[] = [];
    for (let cursor: string | null = null, n = 0; n === 0 || cursor !== null; n++) {
      const { body } = await get(`${path}&limit=1${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
      seen.push(...body[list].map((row: any) => `${row.projectId}/${row[id]}`));
      cursor = body.cursor;
    }
    return seen;
  };
  return { sqlite, session, spore, plan, get, tool, walk };
}

describe('the plan list across Projects', () => {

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
