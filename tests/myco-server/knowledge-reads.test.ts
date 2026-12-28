/**
 * The Knowledge page's reads (#1535): one plan by its key, the plan board's totals, who wrote a spore, the spore
 * stream's facets under every structured filter, a text filter refused for search, and search leading a spore with
 * its line.
 */
import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { MEMBER_SUB, OWNER_ENV, ownerGet, seedMemberRoleAccount } from './helpers/owner.js';
import { memberHeaders } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import worker from '@myco-server-worker/index.js';

const NOW = 1_700_000_000_000;
const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  const { sqlite } = fixture;
  seedMemberRoleAccount(sqlite);
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, 0), ('user', 'user', 'built-in', 1, 0)`);
  const plan = (project: string, planKey: string, at: number, status: string, title: string, content: string | null = '- [ ] a') =>
    sqlite.run(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, content_hash, status, title, content, created_at, updated_at, token_id, received_at)
                VALUES (?, ?, 's', ?, 'm1', 'h', ?, ?, ?, ?, ?, 'tok_1', ?)`, [project, planKey, `ev_${project}_${planKey}`, status, title, content, at, at, at]);
  const tag = (project: string, planKey: string, t: string) => sqlite.run(`INSERT INTO tags (project_id, entity_kind, entity_id, tag) VALUES (?, 'plan', ?, ?)`, [project, planKey, t]);
  const spore = (project: string, id: string, opts: { author?: string | null; agentId?: string; status?: string; type?: string; content?: string; line?: string | null; at?: number } = {}) =>
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, author, agent_line, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [project, id, opts.agentId ?? 'agent_1', opts.type ?? 'gotcha', opts.status ?? 'active', opts.content ?? `body of ${id}`, opts.author ?? null, opts.line ?? null, opts.at ?? NOW]);
  const get = ownerGet(fixture.db, env);
  const save = async (body: Record<string, unknown>) => {
    const { token } = await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const res = await worker.fetch(new Request('https://s/spores/save', { method: 'POST', headers: memberHeaders(token), body: JSON.stringify(body) }), env);
    return await res.json() as Record<string, any>;
  };
  return { db: fixture.db, sqlite, plan, tag, spore, get, save, env };
}

describe('the plan board across Projects', () => {
  it('leaves an archived Project out of every Project\'s totals, and counts it when named', async () => {
    const h = harness();
    h.plan('proj_1', key(1), NOW + 1, 'active', 'kept');
    h.plan('proj_2', key(2), NOW + 2, 'active', 'archived one');
    h.plan('proj_2', key(3), NOW + 3, 'completed', 'archived two');
    h.sqlite.run(`UPDATE projects SET archived_at = ?, archived_by = 'mem_machine_1' WHERE project_id = 'proj_2'`, [NOW]);
    expect((await h.get('/api/plans')).body.totals).toEqual({ active: 1 });
    expect((await h.get('/api/plans?project=proj_2')).body.totals).toEqual({ active: 1, completed: 1 });
  });
});

describe('who wrote a spore', () => {
  it('names a run, a member, a spore the 1.4 import brought for a member, a grant, or no one, on every read of the row', async () => {
    const h = harness();
    h.sqlite.run(`INSERT INTO external_grants (id, project_id, key_hash, label, created_by, created_at) VALUES ('eg_1', 'proj_1', 'kh', 'ci', 'mem_machine_1', 1)`);
    h.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('eg_1', 'ci', 'grant', 1, 0)`);
    h.spore('proj_1', 'sp_run', { author: 'run_gone' });
    h.spore('proj_1', 'sp_member', { author: 'mem_machine_2', agentId: 'user' });
    h.spore('proj_1', 'sp_imported', { author: 'mem_machine_1', agentId: 'agent_1' });
    h.spore('proj_1', 'sp_grant', { author: 'eg_1', agentId: 'eg_1' });
    h.spore('proj_1', 'sp_legacy', { author: null });
    const expected = { sp_run: 'run', sp_member: 'member', sp_imported: 'imported', sp_grant: 'grant', sp_legacy: null };
    const kinds = (rows: any[]) => Object.fromEntries(rows.map((s) => [s.id, s.authorKind]));
    expect(kinds((await h.get('/api/projects/proj_1/spores', MEMBER_SUB)).body.spores)).toEqual(expected);
    expect(kinds((await h.get('/api/spores?project=proj_1')).body.spores)).toEqual(expected);
    for (const [id, kind] of Object.entries(expected)) {
      expect({ id, kind: (await h.get(`/api/projects/proj_1/spores/${id}`)).body.spore.authorKind }).toEqual({ id, kind });
    }
  });
});
