import { expect } from 'bun:test';
import type { ParityScenario } from '../harness.ts';
import { linkedMember, asMember } from '../clients/runs.ts';
import { event, owner } from '../clients/requests.ts';

/** A linked non-admin account reads dashboard views and only its own credentials, and deletes only sessions that are theirs alone. */
export const sessionAuthority: ParityScenario = {
  name: 'session authority: a member who is not an admin is refused administration and answered the read views',
  async run(target) {
    const joined = await linkedMember(target, '1491001');
    const call = (method: string, path: string, body: unknown = {}) => fetch(`${target.url}${path}`, { method, headers: joined.headers, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    try {
      await event(asMember(target, joined.token), `authority-${crypto.randomUUID()}`, 'session.start', { agent: 'claude-code', startedAt: Date.now() });
      for (const [method, path] of [['POST', `/api/projects/${target.projectId}/archive`], ['GET', '/api/kpis?window=7'], ['GET', '/api/settings']] as const) {
        const refused = await call(method, path);
        expect({ path, status: refused.status, body: await refused.json() }).toMatchObject({ path, status: 403, body: { error: 'not_admin' } });
      }
      for (const path of ['/api/status', '/api/projects', `/api/projects/${target.projectId}/sessions`, `/api/projects/${target.projectId}/spores`, `/api/projects/${target.projectId}/plans`, `/api/projects/${target.projectId}/runs`]) expect((await call('GET', path)).status).toBe(200);
      const listed = await (await call('GET', '/api/credentials?purpose=person')).json() as { rows: { id: string; memberId: string }[] };
      expect(listed.rows.length).toBeGreaterThan(0);
      expect([...new Set(listed.rows.map(row => row.memberId))]).toEqual([joined.memberId]);
      const everyone = await owner(target, '/api/credentials?purpose=person');
      const another = everyone.body.rows.find((row: any) => row.memberId !== joined.memberId);
      expect(another).toBeDefined();
      expect((await call('GET', `/api/credentials/${another.id}/activity`)).status).toBe(404);
      expect((await call('GET', `/api/credentials/${listed.rows[0]!.id}/activity`)).status).toBe(200);
      expect((await owner(target, `/api/credentials/${another.id}/activity`)).status).toBe(200);
      expect((await owner(target, '/api/secrets')).status).toBe(200);
      expect((await owner(target, '/api/settings')).status).toBe(200);

      const sessions = `/api/projects/${target.projectId}/sessions`, batch = `/api/projects/${target.projectId}/own-sessions/deletion`;
      const [mine, second, shared, theirs] = ['mine', 'second', 'shared', 'theirs'].map(name => `${name}-${crypto.randomUUID()}`) as [string, string, string, string];
      for (const session of [mine, second, shared]) await event(asMember(target, joined.token), session, 'session.start', { agent: 'claude-code', startedAt: Date.now() });
      await event(target, theirs, 'session.start', { agent: 'claude-code', startedAt: Date.now() });
      const planKey = crypto.randomUUID();
      await event(asMember(target, joined.token), shared, 'plan', { planKey, content: '# Plan', status: 'active', tags: ['plan'] });
      expect((await owner(target, `${sessions}/${shared}/plans/${planKey}/status`, { method: 'POST', body: JSON.stringify({ status: 'completed' }) })).status).toBe(200);
      const offer = async (session: string) => ((await (await call('GET', `${sessions}/${session}`)).json()) as { deletion: { by: string } | null }).deletion?.by ?? null;
      expect([await offer(mine), await offer(shared), await offer(theirs)]).toEqual(['you', 'administrator', null]);
      for (const session of [shared, theirs]) {
        const refused = await call('POST', `${sessions}/${session}/tombstone`);
        expect({ status: refused.status, body: await refused.json() }).toMatchObject({ status: 403, body: { error: 'not_admin' } });
      }
      expect((await call('POST', `${sessions}/${mine}/tombstone`)).status).toBe(202);
      expect(await (await call('POST', batch, { sessionIds: [second, shared, theirs] })).json()).toEqual({ deleted: 1, shared: 1, absent: 1 });
      expect(await Promise.all([mine, second, shared, theirs].map(async session => (await call('GET', `${sessions}/${session}`)).status))).toEqual([404, 404, 200, 200]);
      expect((await owner(target, `${sessions}/${shared}/tombstone`, { method: 'POST', body: '{}' })).status).toBe(202);
    } finally {
      expect((await owner(target, `/api/members/${joined.memberId}/revoke`, { method: 'POST', body: '{}' })).status).toBe(200);
    }
  },
};
