import { launchParentSession, startedWith } from '@myco/member/session-lineage.js';
import { expect } from 'bun:test';
import type { SessionFamily } from '@goondocks/myco-shared/session-family';
import { MEMBER_ID, type ParityScenario, type ParityTarget } from '../harness.ts';
import { enterProjects } from '../clients/identity.ts';
import { createProject, event, mcp, mcpRefusal, owner, untilPublished, type RouteTarget } from '../clients/requests.ts';
import { HYPHA } from '../../helpers/plugins.ts';
import { asMember, linkedMember } from '../clients/runs.ts';
import { telemetryTrace } from '../../myco-server/helpers/telemetry.ts';


/** A launch parent as the start hook reads it from the standard environment member. */
const launchedBy = (child: string, lead: string) => ({ launchParentSessionId: launchParentSession(child, { BAGGAGE: `gen_ai.conversation.id=${encodeURIComponent(lead)}` }) });

/** The page's route, with the headers of the reader it is read as. */
async function route(target: ParityTarget, headers: Record<string, string>, session: string, query = ''): Promise<SessionFamily> {
  const response = await fetch(`${target.url}/api/projects/${target.projectId}/sessions/${encodeURIComponent(session)}/family${query}`, { headers });
  expect(response.status).toBe(200);
  return await response.json() as SessionFamily;
}

/** The tool, read as the member whose machine token `reader` carries. */
const tool = async (reader: RouteTarget, session: string, args: Record<string, unknown> = {}) =>
  await mcp(reader, 'myco_sessions', { op: 'get', id: session, collection: 'family', ...args }) as unknown as SessionFamily;

/** What a family says about where it came from, without the session's own facts. */
const lineageOf = (family: SessionFamily) => ({ startedBy: family.startedBy, continues: family.continues, chain: family.chain, chainEnd: family.chainEnd, chainEndRelation: family.chainEndRelation });

/** One family read through the page's route and the tool, with the same rows; reports never decide a relation; and a lead its reader may not be told of is the one marker. */
export const sessionFamilyParity: ParityScenario = {
  name: 'session family: page and tool read one family, reports decide nothing, a lead is named to whoever may read it, in any Project, and is one marker to anybody else',
  async run(target) {
    const stamp = Date.now();
    const id = (name: string) => `parity-family-${name}-${stamp}`;
    const start = (name: string, at: number, payload: Record<string, unknown> = {}, projectId = target.projectId) =>
      event(target, id(name), 'session.start', { agent: 'claude-code', startedAt: at, ...payload }, at, projectId);

    // Three levels: root started mid, mid started leaf; next continues mid. A later start of mid names another lead and changes nothing.
    await start('root', stamp);
    await start('mid', stamp + 1, launchedBy(id('mid'), id('root')));
    await start('mid', stamp + 9, launchedBy(id('mid'), id('next')));
    await start('leaf', stamp + 2, launchedBy(id('leaf'), id('mid')));
    await start('next', stamp + 3, { parentSessionId: id('mid'), parentReason: 'compact continuation' });

    const ownerHeaders = target.ownerHeaders();
    const leaf = await route(target, ownerHeaders, id('leaf'));
    expect({ ...lineageOf(leaf), children: leaf.children, cursor: leaf.cursor }).toEqual({
      startedBy: { outside: false, projectId: target.projectId, sessionId: id('mid') }, continues: null,
      chain: [
        { relation: 'started_by', session: expect.objectContaining({ sessionId: id('mid') }) },
        { relation: 'started_by', session: expect.objectContaining({ sessionId: id('root') }) },
      ],
      chainEnd: 'root', chainEndRelation: null, children: [], cursor: null,
    });
    const mid = await route(target, ownerHeaders, id('mid'));
    expect(mid.children.map((child) => [child.relation, child.session.sessionId])).toEqual([['started_by', id('leaf')], ['continues', id('next')]]);
    const root = await route(target, ownerHeaders, id('root'));
    expect([root.startedBy, root.chain, root.children.map((child) => child.session.sessionId)]).toEqual([null, [], [id('mid')]]);
    // The tool answers the same rows in the same order, from the same read.
    for (const name of ['root', 'mid', 'leaf']) expect(await tool(target, id(name))).toEqual(await route(target, ownerHeaders, id(name)));
    // Siblings: the lead's children, read through the session's own family.
    expect((await route(target, ownerHeaders, id('leaf'), `?of=${encodeURIComponent(id('mid'))}`)).children.map((child) => child.session.sessionId)).toEqual([id('next')]);
    const paged = await route(target, ownerHeaders, id('mid'), '?limit=1');
    expect([paged.children.map((child) => child.session.sessionId), paged.cursor !== null]).toEqual([[id('leaf')], true]);
    const second = await route(target, ownerHeaders, id('mid'), `?limit=1&cursor=${encodeURIComponent(paged.cursor!)}`);
    expect([second.children.map((child) => child.session.sessionId), second.cursor]).toEqual([[id('next')], null]);
    expect(await tool(target, id('mid'), { limit: 1, cursor: paged.cursor })).toEqual(second);
    // A cursor made for one session is refused on another, by the route and the tool alike.
    expect((await fetch(`${target.url}/api/projects/${target.projectId}/sessions/${id('root')}/family?cursor=${encodeURIComponent(paged.cursor!)}`, { headers: ownerHeaders })).status).toBe(400);
    expect(JSON.stringify(await mcpRefusal(target, 'myco_sessions', { op: 'get', id: id('root'), collection: 'family', cursor: paged.cursor }))).toContain('cursor');
    // Two children at one instant whose ids differ past the basic plane page in byte order across the boundary: U+E000
    // is before U+1F600 in bytes, though not in UTF-16 units, on both targets and through both doors.
    for (const name of ['unicode-\ue000', 'unicode-😀']) await start(name, stamp + 10, launchedBy(id(name), id('root')));
    const byBytes = await route(target, ownerHeaders, id('root'), '?limit=2');
    const after = await route(target, ownerHeaders, id('root'), `?limit=2&cursor=${encodeURIComponent(byBytes.cursor!)}`);
    expect([byBytes.children, after.children].map((page) => page.map((child) => child.session.sessionId))).toEqual([[id('mid'), id('unicode-\ue000')], [id('unicode-😀')]]);
    expect(await tool(target, id('root'), { limit: 2, cursor: byBytes.cursor })).toEqual(after);

    // Work handed on through a plan: received twice, told once from both ends, by the page and the tool, beside the relations.
    const saved = await mcp<{ id: string }>(target, 'myco_plans', { op: 'save', session_id: id('leaf'), plan_key: id('plan'), title: 'Publish the price field',
      content: `# Price\n<!-- myco-handoff:start -->\n- **Source session:** ${id('leaf')}\n<!-- myco-handoff:end -->` });
    for (let i = 0; i < 2; i++) expect((await mcp(target, 'myco_plans', { op: 'receive', id: saved.id, session_id: id('next') })).handed_over_by).toBe(id('leaf'));
    for (const [name, other, given] of [['leaf', 'next', true], ['next', 'leaf', false]] as const) {
      const told = await route(target, ownerHeaders, id(name));
      expect(told.workedWith?.rows.map(({ session, exchanges }) => [session.sessionId, exchanges.map((one) => [one.given, one.title, one.through])])).toEqual([[id(other), [[given, 'Publish the price field', 'myco']]]]);
      expect(await tool(target, id(name))).toEqual(told);
    }

    // Work given through another tool: the call that gave it and the start of the session it was given to name one value.
    const plugins = (await owner(target, '/api/plugins')).body;
    expect((await owner(target, '/api/plugins', { method: 'PUT', body: JSON.stringify({ manifest: JSON.stringify(HYPHA), replaces: null, revision: plugins.revision }) })).status).toBe(200);
    const uid = `${crypto.randomUUID()}/T-1`;
    await start('asked', stamp + 11);
    await event(target, id('asked'), 'tool.use', { toolCallId: crypto.randomUUID(), toolName: 'mcp__hypha__create_task', input: {}, output: JSON.stringify({ task: { uid, ask: 'Count the shelves' } }), success: true }, stamp + 11);
    await start('host', stamp + 12, { startedWith: startedWith({ BAGGAGE: `hypha.task=${encodeURIComponent(uid)}` }, ['hypha.task']) });
    await untilPublished(target, async () => (await route(target, ownerHeaders, id('asked'))).workedWith?.rows ?? [], (rows) => rows.length > 0);
    for (const [name, other, given] of [['asked', 'host', true], ['host', 'asked', false]] as const) {
      const told = await route(target, ownerHeaders, id(name));
      expect(told.workedWith?.rows.map(({ session, exchanges }) => [session.sessionId, exchanges.map((one) => [one.given, one.title, one.through])])).toEqual([[id(other), [[given, 'Count the shelves', 'hypha']]]]);
      expect(await tool(target, id(name))).toEqual(told);
    }

    // The report store, empty and then full with a report naming another lead: the family is unchanged.
    const before = await Promise.all(['mid', 'leaf'].map((name) => route(target, ownerHeaders, id(name))));
    await enterProjects(target, MEMBER_ID, target.projectId);
    const issued = await owner<{ id: string; key: string }>(target, '/api/telemetry/keys', { method: 'POST', body: JSON.stringify({ label: 'parity family sender' }) });
    expect(issued.status).toBe(201);
    const reported = await fetch(`${target.url}/v1/traces`, { method: 'POST', headers: { authorization: `Bearer ${issued.body.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(telemetryTrace(id('root'), id('leaf'), stamp + 2)) });
    expect(reported.status).toBe(200);
    await untilPublished(target, async () => (await owner(target, `/api/projects/${target.projectId}/sessions/${id('leaf')}/invocations`)).body.rows as unknown[], (rows) => rows.length > 0);
    expect(await Promise.all(['mid', 'leaf'].map((name) => route(target, ownerHeaders, id(name))))).toEqual(before);
    expect((await owner(target, `/api/telemetry/keys/${issued.body.id}/revoke`, { method: 'POST', body: '{}' })).body).toEqual({ revoked: true });
    expect(await Promise.all(['mid', 'leaf'].map((name) => route(target, ownerHeaders, id(name))))).toEqual(before);

    // Three leads a member of this Project alone cannot be told of: one in another Project, one deleted, one never captured.
    const elsewhere = await createProject(target, 'Family elsewhere');
    await start('foreign', stamp + 4, {}, elsewhere);
    await start('doomed', stamp + 4);
    const leads = { foreign: id('foreign'), deleted: id('doomed'), unknown: id('never-captured') };
    for (const [name, lead] of Object.entries(leads)) {
      await start(`by-${name}`, stamp + 5, launchedBy(id(`by-${name}`), lead));
      for (const child of [1, 2]) await start(`by-${name}-${child}`, stamp + 5 + child, launchedBy(id(`by-${name}-${child}`), id(`by-${name}`)));
    }
    expect((await owner(target, `/api/projects/${target.projectId}/sessions/${id('doomed')}/tombstone`, { method: 'POST', body: '{}' })).status).toBe(202);

    const joined = await linkedMember(target, `${stamp % 1_000_000}`);
    try {
      const readers = [
        { name: 'administrator', page: ownerHeaders, tool: target as RouteTarget },
        { name: 'member', page: joined.headers, tool: asMember(target, joined.token) },
      ];
      const answers: unknown[] = [];
      for (const [name, lead] of Object.entries(leads)) {
        for (const reader of readers.filter((one) => name !== 'foreign' || one.name === 'member')) {
          const first = await route(target, reader.page, id(`by-${name}`), '?limit=1');
          const next = await route(target, reader.page, id(`by-${name}`), `?limit=1&cursor=${encodeURIComponent(first.cursor!)}`);
          const viaTool = await tool(reader.tool, id(`by-${name}`), { limit: 1 });
          const summary = (await fetch(`${target.url}/api/projects/${target.projectId}/sessions/${id(`by-${name}`)}`, { headers: reader.page }).then((r) => r.json())) as { session: unknown };
          const listed = await mcp(reader.tool, 'myco_sessions', { op: 'get', id: id(`by-${name}`) });
          for (const answer of [first, next, viaTool, summary, listed]) expect({ reader: reader.name, lead: name, leaks: JSON.stringify(answer).includes(lead) }).toEqual({ reader: reader.name, lead: name, leaks: false });
          expect(viaTool).toEqual(first);
          expect([first.children.length, next.children.length, next.cursor]).toEqual([1, 1, null]);
          expect((summary.session as { startedBy: unknown }).startedBy).toEqual({ outside: true });
          expect(listed.started_by).toEqual({ outside: true });
          answers.push(lineageOf(first), lineageOf(next));
        }
      }
      // Whoever reads both Projects is told of the one in the other, by the page and the tool, from both ends.
      const told = await route(target, ownerHeaders, id('by-foreign'));
      const above = { projectId: elsewhere, sessionId: id('foreign') };
      expect([told.startedBy, told.chain.map(({ session: { projectId, sessionId } }) => ({ projectId, sessionId }))]).toEqual([{ outside: false, ...above }, [above]]);
      expect(await tool(target, id('by-foreign'))).toEqual(told);
      const below = await fetch(`${target.url}/api/projects/${elsewhere}/sessions/${id('foreign')}/family`, { headers: ownerHeaders }).then((r) => r.json()) as SessionFamily;
      expect(below.children.map(({ session: { projectId, sessionId } }) => ({ projectId, sessionId }))).toEqual([{ projectId: target.projectId, sessionId: id('by-foreign') }]);
      // Every reason and every reader gets the same answer.
      expect(new Set(answers.map((answer) => JSON.stringify(answer)))).toEqual(new Set([JSON.stringify({ startedBy: { outside: true }, continues: null, chain: [], chainEnd: 'outside', chainEndRelation: 'started_by' })]));
    } finally {
      expect((await owner(target, `/api/members/${joined.memberId}/revoke`, { method: 'POST', body: '{}' })).status).toBe(200);
    }
  },
};
