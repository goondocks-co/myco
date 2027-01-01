/** A session receives a handoff another one prepared: what it is answered, and what both sessions' families tell of it. */
import { describe, expect, it } from 'bun:test';
import type { SessionFamily } from '@goondocks/myco-shared/session-family';
import worker from '@myco-server-worker/index.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { enterProjects } from './helpers/projects.js';
import { envelope, memberHeaders, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import { tombstoneSession } from './helpers/session-deletion.js';

const handing = (from: string) => `# Publish the price field

<!-- myco-handoff:start -->
## Handoff
- **Generated:** 2026-01-01T10:00:00Z
- **Source session:** \`${from}\`

### Digest
Publish it.
<!-- myco-handoff:end -->
`;

async function rig() {
  const e = sqliteEnv();
  const now = Date.now();
  const giver = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  const taker = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now);
  await enterProjects(e.db, 'mem_machine_1', 'proj_1', 'proj_2');
  let event = 100;
  const start = async (token: string, sessionId: string, project = 'proj_1') => {
    const sent = await worker.fetch(memberPost(token, envelope({ eventId: uuid(event++), sessionId, kind: 'session.start', createdAt: now, payload: { agent: 'claude-code', startedAt: now } }), '/events', { [PROJECT_HEADER]: project }), e.env);
    expect(await sent.json()).toMatchObject({ persisted: true });
  };
  const call = async (token: string, name: string, args: Record<string, unknown>) => {
    const sent = await worker.fetch(new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(token),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { project: 'proj_1', ...args } } }) }), e.env);
    return ((await sent.json()) as { result: { structuredContent: { result: any } } }).result.structuredContent.result;
  };
  const plan = async (sessionId: string, key: string, title: string, content: string) =>
    (await call(giver.token, 'myco_plans', { op: 'save', session_id: sessionId, plan_key: key, title, content })).id as string;
  const family = async (sessionId: string, project = 'proj_1') =>
    await (await worker.fetch(await asOwner(e.db, `/api/projects/${project}/sessions/${sessionId}/family`), { ...e.env, ...OWNER_ENV })).json() as SessionFamily;
  const met = ({ workedWith }: SessionFamily) => workedWith?.rows.map(({ session, exchanges }) => [session.projectId, session.sessionId, ...exchanges.map(({ given, title, through }) => `${given ? 'gave' : 'got'} ${title} through ${through}`)]);
  return { ...e, now, giver, taker, start, call, plan, family, met };
}

describe('a handoff received', () => {
  it('answers the plan, and both sessions tell of it once, in the page and by the tool', async () => {
    const { giver, taker, start, call, plan, family, met, db, now } = await rig();
    for (const id of ['lead', 'other']) await start(giver.token, id);
    await start(taker.token, 'worker');
    const handed = await plan('lead', 'price', 'Publish the price field', handing('lead')), bare = await plan('lead', 'bare', 'Nothing handed', '# Nothing handed');
    const receive = (id: string, sessionId = 'worker') => call(taker.token, 'myco_plans', { op: 'receive', id, session_id: sessionId });

    const { handed_over_by: from, ...answered } = await receive(handed);
    expect([from, answered]).toEqual(['lead', await call(taker.token, 'myco_plans', { op: 'get', id: handed })]);
    await receive(handed);
    expect((await receive(bare)).handed_over_by).toBeNull();
    // Another machine's session takes nothing over, and neither does the one that prepared it.
    expect(await receive(handed, 'other')).toMatchObject({ ok: false });
    await call(giver.token, 'myco_plans', { op: 'receive', id: handed, session_id: 'lead' });

    const [lead, other] = [await family('lead'), await family('other')];
    expect([met(lead), met(await family('worker')), met(other)]).toEqual([
      [['proj_1', 'worker', 'gave Publish the price field through myco']], [['proj_1', 'lead', 'got Publish the price field through myco']], []]);
    expect(await call(taker.token, 'myco_sessions', { op: 'get', id: 'lead', collection: 'family' })).toEqual(lead);

    // A session handed work twice stands once, with both, newest first.
    await receive(await plan('lead', 'stock', 'Check the stock', handing('lead')));
    expect(met(await family('worker'))?.map((row) => [row[1], row.slice(2).sort()])).toEqual([['lead', ['got Check the stock through myco', 'got Publish the price field through myco']]]);

    expect((await tombstoneSession({ db }, { projectId: 'proj_1' }, 'lead', 'owner', now)).applied).toBe(true);
    expect(met(await family('worker'))).toEqual([]);
  });

  it('names a session of another Project to whoever reads both, and is silent to anybody else', async () => {
    const { giver, taker, start, call, plan, family, met, db, sqlite } = await rig();
    sqlite.run("UPDATE members SET role='member' WHERE id='mem_machine_2'");
    await enterProjects(db, 'mem_machine_2', 'proj_1');
    await start(giver.token, 'lead', 'proj_2');
    await start(giver.token, 'keeper');
    await start(taker.token, 'worker');
    await call(taker.token, 'myco_plans', { op: 'receive', id: await plan('keeper', 'price', 'Publish the price field', handing('lead')), session_id: 'worker' });
    expect([met(await family('worker')), met(await family('lead', 'proj_2'))]).toEqual([
      [['proj_2', 'lead', 'got Publish the price field through myco']], [['proj_1', 'worker', 'gave Publish the price field through myco']]]);
    const seen = await call(taker.token, 'myco_sessions', { op: 'get', id: 'worker', collection: 'family' });
    expect([seen.workedWith, JSON.stringify(seen).includes('proj_2')]).toEqual([{ rows: [], more: false }, false]);
  });
});
