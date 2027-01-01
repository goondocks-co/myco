/** A session receives a handoff another one prepared: what it is answered, and what both sessions' families tell of it. */
import { describe, expect, it } from 'bun:test';
import type { SessionFamily } from '@goondocks/myco-shared/session-family';
import { startedWith } from '@myco/member/session-lineage.js';
import worker from '@myco-server-worker/index.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { documentTurnInput } from '@myco-server-worker/content/turn-material.js';
import { handoffOf } from '@myco-server-worker/core/lineage/handoff.js';
import { keepHandedWork } from '@myco-server-worker/db/lineage/evidence.js';
import { addPlugins, HYPHA } from '../helpers/plugins.js';
import { enterProjects } from './helpers/projects.js';
import { envelope, memberHeaders, memberPost, publishFixture, publishFixtureDocuments, readFixtureRecords, sqliteEnv, uuid } from './helpers/fixtures.js';
import { captureTranscriptIn } from './helpers/document-stores.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueMemberToken } from './helpers/member-token.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import { tombstoneSession } from './helpers/session-deletion.js';

const handing = (from: string, line = `- **Source session:** \`${from}\``) => `# Publish the price field

<!-- myco-handoff:start -->
## Handoff
- **Generated:** 2026-01-01T10:00:00Z
${line}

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
  await addPlugins(e.db, HYPHA);
  let event = 100;
  const start = async (token: string, sessionId: string, project = 'proj_1', facts: Record<string, unknown> = {}) => {
    const sent = await worker.fetch(memberPost(token, envelope({ eventId: uuid(event++), sessionId, kind: 'session.start', createdAt: now, payload: { agent: 'claude-code', startedAt: now, ...facts } }), '/events', { [PROJECT_HEADER]: project }), e.env);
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
  /** Tool calls of a session as its hooks report them, published into its document. */
  const calls = async (token: string, sessionId: string, made: readonly [tool: string, input: unknown, output: unknown][], project = 'proj_1') => {
    for (const [toolName, input, output] of made) {
      const payload = { toolCallId: uuid(event), toolName, input, output: JSON.stringify(output), success: true };
      const sent = await worker.fetch(memberPost(token, envelope({ eventId: uuid(event++), sessionId, kind: 'tool.use', createdAt: now, payload }), '/events', { [PROJECT_HEADER]: project }), e.env);
      expect(await sent.json()).toMatchObject({ persisted: true });
    }
    await publishFixture(e, now);
  };
  return { ...e, now, giver, taker, start, call, calls, plan, family, met };
}

describe('a handoff received', () => {
  it('answers the plan, and both sessions tell of it, as long as both stand', async () => {
    const { giver, taker, start, call, plan, family, met, db, now } = await rig();
    for (const id of ['lead', 'other']) await start(giver.token, id);
    await start(taker.token, 'worker');
    const handed = await plan('lead', 'price', 'Publish the price field', handing('lead')), bare = await plan('lead', 'bare', 'Nothing handed', '# Nothing handed');
    const receive = (id: string, sessionId = 'worker') => call(taker.token, 'myco_plans', { op: 'receive', id, session_id: sessionId });

    const { handed_over_by: from, ...answered } = await receive(handed);
    expect([from, answered]).toEqual(['lead', await call(taker.token, 'myco_plans', { op: 'get', id: handed })]);
    expect((await receive(bare)).handed_over_by).toBeNull();
    // A plan that names a session which never saved it proves nothing of that session.
    const claimed = await plan('other', 'claimed', 'Claimed', handing('lead'));
    expect(await receive(claimed)).toMatchObject({ handed_over_by: null, not_linked: expect.any(String), title: 'Claimed' });
    // Another machine's session takes nothing over, and neither does the one that prepared it.
    expect(await receive(handed, 'other')).toMatchObject({ ok: false });
    expect(await call(giver.token, 'myco_plans', { op: 'receive', id: handed, session_id: 'lead' })).toMatchObject({ handed_over_by: null, not_linked: expect.any(String) });

    expect([met(await family('lead')), met(await family('worker')), met(await family('other'))]).toEqual([
      [['proj_1', 'worker', 'gave Publish the price field through myco']], [['proj_1', 'lead', 'got Publish the price field through myco']], []]);

    // A session handed work twice stands once, with all of it.
    await receive(await plan('lead', 'stock', 'Check the stock', handing('lead', '* **Source session**: lead (claude-code)')));
    // So does one who changed a plan that another session made.
    const shared = await plan('other', 'shared', 'Shared', '# Shared');
    await call(giver.token, 'myco_plans', { op: 'save', id: shared, session_id: 'lead', content: handing('lead') });
    expect((await receive(shared)).handed_over_by).toBe('lead');
    expect(met(await family('worker'))?.map((row) => [row[1], row.slice(2).sort()])).toEqual([['lead', ['got Check the stock through myco', 'got Publish the price field through myco', 'got Shared through myco']]]);

    // The name of a plan goes with the session that made it, and every link with either of its two.
    expect((await tombstoneSession({ db }, { projectId: 'proj_1' }, 'other', 'owner', now)).applied).toBe(true);
    expect(met(await family('worker'))?.flatMap((row) => row.slice(2)).sort()).toEqual(['got Check the stock through myco', 'got Publish the price field through myco', 'got null through myco']);
    expect((await tombstoneSession({ db }, { projectId: 'proj_1' }, 'lead', 'owner', now)).applied).toBe(true);
    expect(met(await family('worker'))).toEqual([]);
  });

  it('names a session of another Project to whoever reads both, and is silent to anybody else', async () => {
    const { giver, taker, start, call, plan, family, met, db, sqlite, now } = await rig();
    sqlite.run("UPDATE members SET role='member' WHERE id='mem_machine_2'");
    await enterProjects(db, 'mem_machine_2', 'proj_1');
    await start(giver.token, 'lead', 'proj_2');
    await start(giver.token, 'keeper');
    await start(taker.token, 'worker');
    const key = await plan('keeper', 'price', 'Publish the price field', '# Price');
    await keepHandedWork(db, { projectId: 'proj_1', sessionId: 'worker', source: 'myco', exchange: key, from: 'lead', at: now });
    expect([met(await family('worker')), met(await family('lead', 'proj_2'))]).toEqual([
      [['proj_2', 'lead', 'got Publish the price field through myco']], [['proj_1', 'worker', 'gave Publish the price field through myco']]]);
    const seen = await call(taker.token, 'myco_sessions', { op: 'get', id: 'worker', collection: 'family' });
    expect([seen.workedWith, JSON.stringify(seen).includes('proj_2')]).toEqual([{ rows: [], more: false }, false]);
  });

  it('reads the whole id a handoff names, or none', () => {
    const named = (line: string) => handoffOf(handing('', line))?.session;
    expect(['- **Source session:** `sitzung/ä-1`', '- Source session: a:b.c (codex)', '- **Source session:** one, two', '- **Source session:** : none', `- **Source session:** ${'x'.repeat(385)}`].map(named))
      .toEqual(['sitzung/ä-1', 'a:b.c', 'one', null, null]);
  });

  it('reads a plan of any length and shape in time with its length', () => {
    const start = '<!-- myco-handoff:start -->', end = '<!-- myco-handoff:end -->';
    const began = performance.now();
    for (const text of [start.repeat(80_000), start + '\n'.repeat(2_000_000) + end, `${start}\n- **Source session:**${' '.repeat(2_000_000)}${end}`, `${start}\n- ${'*'.repeat(2_000_000)}${end}`]) expect(handoffOf(text)?.session ?? null).toBeNull();
    expect(performance.now() - began).toBeLessThan(5_000);
  });
});

describe('work handed over through another tool', () => {
  const HUB = '7f9c2ba4-e88f-4d2c-9a51-3f0f4b7c6d10';
  const gave = (uid: string, ask = 'Check the stock\n\nEvery shelf of it.') => ['mcp__hypha__create_task', { ask }, { task: { id: 'T-12', uid, ask } }] as const;
  const took = (uid: string) => ['mcp__plugin_hypha_hypha__claim', { task_id: 'T-12' }, { content: [{ type: 'text', text: JSON.stringify({ task: { uid } }) }] }] as const;
  const begun = (value: string) => ({ startedWith: startedWith({ BAGGAGE: `tenant=secret,hypha.task=${encodeURIComponent(value)}` }, ['hypha.task']) });

  it('links the session that gave it with each that took it, by a call or by what it was started with', async () => {
    const { giver, taker, start, call, calls, family, met } = await rig();
    await start(giver.token, 'lead');
    await start(taker.token, 'worker', 'proj_2');
    await calls(giver.token, 'lead', [[...gave(`${HUB}/T-12`)], [...gave(`${HUB}/T-12`)]]);
    expect(met(await family('lead'))).toEqual([]);
    await calls(taker.token, 'worker', [[...took(`${HUB}/T-12`)]], 'proj_2');
    await start(taker.token, 'hosted', 'proj_1', begun(`${HUB}/T-12`));
    // What a tool starts a session with is passed on to whatever that session starts.
    await start(taker.token, 'helper', 'proj_1', { ...begun(`${HUB}/T-12`), launchParentSessionId: 'hosted' });

    const lead = await family('lead');
    expect([met(lead)?.sort(), met(await family('worker', 'proj_2')), met(await family('hosted')), met(await family('helper'))]).toEqual([
      [['proj_1', 'hosted', 'gave Check the stock through hypha'], ['proj_2', 'worker', 'gave Check the stock through hypha']],
      [['proj_1', 'lead', 'got Check the stock through hypha']], [['proj_1', 'lead', 'got Check the stock through hypha']], []]);
    expect(await call(giver.token, 'myco_sessions', { op: 'get', id: 'lead', collection: 'family' })).toEqual(lead);
  });

  it('takes a session for its launcher’s child only by the launcher its reader is told of', async () => {
    const { giver, taker, start, call, calls, family, met, db, sqlite } = await rig();
    await start(giver.token, 'lead');
    await calls(giver.token, 'lead', [[...gave(HUB)]]);
    await start(taker.token, 'helper', 'proj_1', { ...begun(HUB), launchParentSessionId: 'starter' });
    const linked = [['proj_1', 'helper', 'gave Check the stock through hypha']];
    expect(met(await family('lead'))).toEqual(linked);
    // Its own Project's session by that id is its launcher, whatever another Project has by the same name.
    await start(taker.token, 'starter', 'proj_2', begun(HUB));
    expect(met(await family('lead'))).toEqual([['proj_2', 'starter', 'gave Check the stock through hypha']]);
    sqlite.run("UPDATE members SET role='member' WHERE id='mem_machine_2'");
    await enterProjects(db, 'mem_machine_2', 'proj_1');
    const seen = await call(taker.token, 'myco_sessions', { op: 'get', id: 'lead', collection: 'family' }) as SessionFamily;
    expect(met(seen)).toEqual(linked);
    await start(taker.token, 'starter');
    expect(met(await family('lead'))?.map((row) => row[1]).sort()).toEqual(['helper', 'starter']);
  });

  /** A transcript in which the lead gave work once, and was answered so. */
  const transcript = async (serverEnv: ServerEnv, now: number, ask: string, failed = false) => {
    const text = [{ type: 'user', uuid: 'asked', promptId: 'turn', message: { content: 'Hand it on' } },
      { type: 'assistant', uuid: 'called', message: { content: [{ type: 'tool_use', id: 'gave', name: 'mcp__hypha__create_task', input: { ask } }] } },
      { type: 'user', uuid: 'answered', message: { content: [{ type: 'tool_result', tool_use_id: 'gave', is_error: failed, content: [{ type: 'text', text: JSON.stringify({ task: { ask, uid: HUB } }) }] }] } },
    ].map((row) => JSON.stringify({ ...row, timestamp: new Date(now).toISOString() })).join('\n') + '\n';
    await captureTranscriptIn(serverEnv, { projectId: 'proj_1', session: 'lead', transcript: 'tx_' + 'a'.repeat(32), text, now, baseOffset: 0, agent: 'claude-code' });
    for (let pass = 0; pass < 3; pass += 1) await publishFixtureDocuments(serverEnv, now);
  };

  it('opens the session started with it in the words of who gave it, and no other session or turn', async () => {
    const { start, calls, now, env, serverEnv, db } = await rig();
    await ensureMember(db, 'member', now, 'member');
    const { token } = await issueMemberToken(db, { memberId: 'member', machineId: 'machine' }, now);
    await enterProjects(db, 'member', 'proj_1');
    // Its later start arrives before the one that opened it.
    await start(token, 'hosted', 'proj_1', { ...begun(HUB), startedAt: now + 5 });
    await start(token, 'hosted', 'proj_1', begun(HUB));
    await start(token, 'typed');
    // A person's own session goes on as theirs when it is later started again with work.
    await start(token, 'typed', 'proj_1', { ...begun(HUB), startedAt: now + 5 });
    // So does one that takes work by a call in the very moment it starts, and a call before the start takes nothing from it.
    await start(token, 'asked');
    await calls(token, 'asked', [[...took(HUB)]]);
    await calls(token, 'early', [[...took(HUB)]]);
    await start(token, 'early', 'proj_1', { ...begun(HUB), startedAt: now + 5 });
    const read: Record<string, unknown> = {};
    for (const [index, session] of ['hosted', 'typed', 'asked', 'early'].entries()) {
      const asked = (content: string, turn: number) => ({ type: 'user', uuid: `${session}-${turn}`, promptId: `p${turn}`, origin: { kind: 'human' }, message: { role: 'user', content } });
      const text = [asked('Your task is in /work/task.md. Read that whole file now.', 0),
        { type: 'assistant', uuid: `${session}-read`, message: { content: [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/work/task.md' } }] } },
        { type: 'user', uuid: `${session}-seen`, message: { content: [{ type: 'tool_result', tool_use_id: 'read', is_error: false, content: '     1\tCheck the stock' }] } },
        asked('Count the till too', 1)].map((line, at) => JSON.stringify({ ...line, timestamp: new Date(now + at * 1000).toISOString() })).join('\n') + '\n';
      await captureTranscriptIn(serverEnv, { projectId: 'proj_1', session, transcript: `tx_${String(index).repeat(32)}`, text, now, baseOffset: 0, agent: 'claude-code' });
      for (let pass = 0; pass < 3; pass += 1) await publishFixtureDocuments(serverEnv, now);
      const get = async (path: string) => await (await worker.fetch(await asOwner(db, `/api/projects/proj_1/sessions/${session}${path}`), { ...env, ...OWNER_ENV })).json() as any;
      const turns = (await get('/turns?origins=user,agent_dispatch&order=asc')).rows as { promptId: string; origin: string; lead: string | null }[];
      const learned = await Promise.all(turns.map(async ({ promptId }) => (await documentTurnInput(serverEnv, 'proj_1', session, promptId))!.origin));
      read[session] = [(await get('')).personTurns, turns.map(({ origin }) => origin), learned, turns[0]!.lead];
    }
    const given = ['agent_dispatch', 'user'], own = ['user', 'user'];
    const task = 'Task from the launching agent: Check the stock';
    expect(read).toEqual({ hosted: [1, given, given, task], typed: [2, own, own, null], asked: [2, own, own, null], early: [1, given, given, task] });
  });

  it('reads the whole of a long answer in a transcript', async () => {
    const { taker, start, family, met, now, serverEnv } = await rig();
    await transcript(serverEnv, now, `Count the shelves\n${'All of them. '.repeat(1_000)}`);
    await start(taker.token, 'hosted', 'proj_1', begun(HUB));
    expect(met(await family('hosted'))).toEqual([['proj_1', 'lead', 'got Count the shelves through hypha']]);
  });

  it('believes no report of success where the transcript says the call failed', async () => {
    const { taker, start, family, met, now, env, serverEnv, db } = await rig();
    await transcript(serverEnv, now, 'Check the stock', true);
    const held = (await readFixtureRecords(serverEnv, 'proj_1', 'lead')).find(({ k }) => k === 'tool')!;
    const [toolName, input, output] = gave(HUB), { token } = await issueMemberToken(db, { memberId: 'member', machineId: 'machine' }, now);
    await enterProjects(db, 'member', 'proj_1');
    const late = envelope({ eventId: uuid(900), sessionId: 'lead', kind: 'tool.use', createdAt: now, payload: { toolCallId: held.id, promptId: held.prompt_id, toolName, input, output: JSON.stringify(output), success: true } });
    expect(await (await worker.fetch(memberPost(token, late), env)).json()).toMatchObject({ persisted: true });
    for (let pass = 0; pass < 3; pass += 1) await publishFixtureDocuments(serverEnv, now);
    await start(taker.token, 'hosted', 'proj_1', begun(HUB));
    expect(met(await family('hosted'))).toEqual([]);
  });

  it('links nothing by a number, a failed or a cut answer, one side alone, or a session the reader may not see', async () => {
    const { giver, taker, start, call, calls, family, met, db, sqlite } = await rig();
    for (const id of ['lead', 'other']) await start(giver.token, id);
    await start(taker.token, 'worker');
    const [alone, refused, cut] = ['1', '2', '3'].map((digit) => digit.repeat(32)) as [string, string, string];
    await calls(giver.token, 'lead', [[...gave('T-12')], [...gave(alone)], [...gave(refused)], [...gave(cut)]]);
    await calls(taker.token, 'worker', [[...took('T-12')], ['mcp__hypha__claim', {}, { isError: true, task: { uid: refused } }], ['mcp__hypha__claim', {}, `{"task":{"uid":"${cut}","ask":"Che`], ['mcp__post__claim', {}, { task: { uid: alone } }]]);
    await start(taker.token, 'plain', 'proj_1', begun('T-12'));
    for (const id of ['lead', 'worker', 'plain']) expect(met(await family(id))).toEqual([]);

    await start(giver.token, 'away', 'proj_2');
    await calls(giver.token, 'away', [[...gave(`${HUB}/T-13`)]], 'proj_2');
    await calls(taker.token, 'worker', [[...took(`${HUB}/T-13`)]]);
    expect(met(await family('worker'))).toEqual([['proj_2', 'away', 'got Check the stock through hypha']]);
    sqlite.run("UPDATE members SET role='member' WHERE id='mem_machine_2'");
    await enterProjects(db, 'mem_machine_2', 'proj_1');
    const seen = await call(taker.token, 'myco_sessions', { op: 'get', id: 'worker', collection: 'family' });
    expect([seen.workedWith.rows, JSON.stringify(seen).includes('proj_2')]).toEqual([[], false]);
  });
});
