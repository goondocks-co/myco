/** The server's plugins: who reads and changes them, and what adding one changes. */
import { describe, expect, it } from 'bun:test';
import type { PluginList } from '@goondocks/myco-shared/activity/plugins';
import { startedWith } from '@myco/member/session-lineage.js';
import worker from '@myco-server-worker/index.js';
import { HYPHA, ROUTR } from '../helpers/plugins.js';
import { envelope, memberHeaders, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';

async function rig() {
  const e = sqliteEnv(), env = { ...e.env, ...OWNER_ENV };
  seedMemberRoleAccount(e.sqlite);
  const ask = async (path: string, method = 'GET', body?: unknown, sub?: string) => {
    const answer = await worker.fetch(new Request(`https://s${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: await ownerCookie(e.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' } }), env);
    return { status: answer.status, body: await answer.json() as any };
  };
  const list = async (sub?: string) => (await ask('/api/plugins', 'GET', undefined, sub)).body as PluginList;
  const save = async (manifest: unknown, { replaces = null as string | null, revision, sub }: { replaces?: string | null; revision?: number; sub?: string } = {}) =>
    ask('/api/plugins', 'PUT', { manifest: typeof manifest === 'string' ? manifest : JSON.stringify(manifest), replaces, revision: revision ?? (await list()).revision }, sub);
  const remove = async (id: string, revision?: number, sub?: string) => ask(`/api/plugins/${id}?revision=${revision ?? (await list()).revision}`, 'DELETE', undefined, sub);
  return { ...e, ask, list, save, remove };
}
const held = ({ plugins }: PluginList) => plugins.map(({ manifest: { id, name }, removedAt }) => [id, name, removedAt === null]);

describe('the server’s plugins', () => {
  it('starts with none, and an administrator adds, edits and removes them', async () => {
    const { list, save, remove } = await rig();
    expect(await list()).toEqual({ revision: 0, plugins: [] });
    expect((await save(HYPHA)).body).toMatchObject({ applied: true, id: 'hypha' });
    expect((await save(ROUTR)).status).toBe(200);
    expect((await save({ ...ROUTR, name: 'Router' }, { replaces: 'routr' })).status).toBe(200);
    expect(held(await list())).toEqual([['hypha', HYPHA.name, true], ['routr', 'Router', true]]);
    // A removed plugin keeps the words of the sessions it was used in, and can be added again.
    expect((await remove('hypha')).status).toBe(200);
    expect(held(await list())).toEqual([['routr', 'Router', true], ['hypha', HYPHA.name, false]]);
    expect((await remove('hypha')).status).toBe(409);
    expect((await save(HYPHA)).status).toBe(200);
    expect(held(await list()).every(([, , live]) => live)).toBe(true);
  });

  it('refuses a manifest Myco can not use, another plugin’s place, and a change to a list that moved', async () => {
    const { list, save, remove } = await rig();
    await save(HYPHA);
    const { revision } = await list();
    for (const [manifest, replaces] of [['{', null], [{ ...ROUTR, id: 'myco' }, null], [HYPHA, null], [{ ...HYPHA, id: 'other' }, 'hypha'], [{ ...ROUTR, recognise: HYPHA.recognise }, null]] as const) {
      const refused = await save(manifest, { replaces });
      expect([refused.status, refused.body.problems.length > 0]).toEqual([422, true]);
    }
    expect((await save(ROUTR, { replaces: 'routr' })).status).toBe(404);
    await save(ROUTR);
    expect([(await save({ ...HYPHA, name: 'Late' }, { replaces: 'hypha', revision })).status, (await remove('routr', revision)).status]).toEqual([409, 409]);
    expect(held(await list())).toEqual([['hypha', HYPHA.name, true], ['routr', ROUTR.name, true]]);
  });

  it('is read by every member, who is not told who added one and can change none', async () => {
    const { list, save, remove } = await rig();
    await save(HYPHA);
    expect((await list()).plugins[0]!.addedBy).toBe('mem_machine_1');
    const read = await list(MEMBER_SUB);
    expect([held(read), 'addedBy' in read.plugins[0]!]).toEqual([[['hypha', HYPHA.name, true]], false]);
    expect([(await save(ROUTR, { sub: MEMBER_SUB })).status, (await remove('hypha', undefined, MEMBER_SUB)).status]).toEqual([403, 403]);
    expect(held(await list())).toHaveLength(1);
  });

  it('names to a machine what its tools start sessions with, which then sends nothing else of them', async () => {
    const { db, env, save } = await rig();
    const { token } = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const start = envelope({ eventId: uuid(1), sessionId: 's', kind: 'session.start', createdAt: Date.now(), payload: { agent: 'claude-code', startedAt: Date.now() } });
    expect(await (await worker.fetch(memberPost(token, start), env)).json()).toMatchObject({ persisted: true });
    const named = async () => (await (await worker.fetch(new Request('https://s/context/session', { method: 'POST', headers: memberHeaders(token), body: JSON.stringify({ sessionId: 's', kind: 'start' }) }), env)).json() as { startedWith: string[] }).startedWith;
    expect(await named()).toEqual([]);
    await save(HYPHA);
    expect(await named()).toEqual(['hypha.task']);
    const work = '7f9c2ba4-e88f-4d2c-9a51-3f0f4b7c6d10', BAGGAGE = `tenant=secret,hypha.task=${work},routr.run=${work}`;
    expect([startedWith({ BAGGAGE }, []), startedWith({ BAGGAGE }, await named())]).toEqual([undefined, [`hypha.task=${work}`]]);
  });
});
