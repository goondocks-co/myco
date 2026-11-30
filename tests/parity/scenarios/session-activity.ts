import { expect } from 'bun:test';
import type {
  session_activity_SessionActivityRow as SessionActivityRow,
} from '@myco-server-worker/read/catalog/session-activity.js';
import { TURN_MYCO_ACTIVITY_LIMIT } from '@myco-server-worker/constants.js';
import type { MycoActivity } from '@goondocks/myco-shared/myco-activity';
import { SEARCH_MAX_LIMIT, type SearchAnswer } from '@goondocks/myco-shared/search-types';
import { normalizeHookInput } from '@myco/hooks/normalize.js';
import { TOOL_OUTPUT_CAPTURE_CHARS } from '@myco/constants.js';
import { toolUseEvent } from '@myco/member/envelope.js';
import { turn } from '../clients/capture.ts';
import { saveSpore } from '../clients/knowledge.ts';
import { mcp } from '../clients/requests.ts';
import { documentsPublished, expectPersisted, type ParityScenario } from '../harness.ts';

/** Tool outcomes are read through turns; activity serves related sessions. */
export const sessionActivityParity: ParityScenario = {
  name: 'session activity: stored reasons, scoped keyset filters, prompt targets and success upgrade',
  async run(target) {
    const stamp = Date.now();
    const session = `parity-activity-${stamp}`;
    const prompt = crypto.randomUUID();
    const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
    const searchCallId = crypto.randomUUID();
    const query = `orchard${stamp}`;
    const input = { query, type: 'spore', mode: 'semantic', status: 'all', match: 'all', limit: 2 };
    const post = async (kind: string, at: number, payload: Record<string, unknown>, refusal?: string) => {
      const response = await fetch(`${target.url}/events`, {
        method: 'POST', headers: { ...target.memberHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({ eventId: crypto.randomUUID(), sessionId: session, kind, createdAt: at, channel: 'cli', producer: { adapter: 'parity', version: '1' }, payload }),
      });
      if (refusal === undefined) await expectPersisted(response, kind);
      else expect(await response.json()).toMatchObject({ persisted: false, code: refusal });
    };
    const read = async (query = '') => {
      const response = await fetch(`${target.url}/api/projects/${target.projectId}/sessions/${session}/activity${query}`, { headers: target.ownerHeaders() });
      expect(response.status).toBe(200);
      return await response.json() as { rows: SessionActivityRow[]; cursor: string | null };
    };
    await post('session.start', stamp, { agent: 'claude-code', startedAt: stamp });
    await post('prompt', stamp + 1, { promptId: prompt, origin: 'user', text: 'Inspect activity' });
    const reasons = ['reported', 'no_result', 'pending_limit', 'no_result', 'no_result'] as const;
    for (const [index, resultReason] of reasons.entries()) {
      await post('tool.use', stamp + index + 2, { toolCallId: ids[index], promptId: index === 0 ? prompt : undefined, toolName: index === 0 ? 'Read' : 'Bash', input: { secret: 'activity input secret' }, output: 'activity output secret', success: false, resultReason });
    }
    await documentsPublished(target, session);
    const full = await read();
    expect(full.rows).toEqual([]);
    expect(JSON.stringify(full)).not.toMatch(/activity input secret|activity output secret/);
    for (const query of ['?tool=Read', '?type=failure', '?type=no_result', '?failed=true']) {
      const response = await fetch(`${target.url}/api/projects/${target.projectId}/sessions/${session}/activity${query}`, { headers: target.ownerHeaders() });
      expect(response.status).toBe(400);
    }
    const turns = await fetch(`${target.url}/api/projects/${target.projectId}/sessions/${session}/turns?filter=failed`, { headers: target.ownerHeaders() });
    expect((await turns.json() as { rows: { promptId: string; failedTools: number }[] }).rows).toEqual([
      expect.objectContaining({ promptId: prompt, failedTools: 1 }),
    ]);
    for (const [toolCallId, toolName, args] of [
      [searchCallId, 'myco-myco_search', input],
      [crypto.randomUUID(), 'call_mcp_tool', { ServerName: 'myco', ToolName: 'myco_spores', Arguments: { op: 'get' } }],
      [crypto.randomUUID(), 'mcp__other__myco_search', {}],
      [crypto.randomUUID(), 'call_mcp_tool', { ServerName: 'other', ToolName: 'myco_search', Arguments: {} }],
    ] as const) await post('tool.use', stamp + 10, { toolCallId, promptId: prompt, toolName, input: args, success: true });
    await documentsPublished(target, session);
    const counted = await fetch(`${target.url}/api/projects/${target.projectId}/sessions/${session}/turns`, { headers: target.ownerHeaders() });
    expect((await counted.json() as { rows: unknown[] }).rows).toEqual([expect.objectContaining({ mycoCalls: 2, toolRollup: expect.objectContaining({ myco: [
      { name: 'myco_search', count: 1, failed: 0 }, { name: 'myco_spores:get', count: 1, failed: 0 },
    ] }) })]);
    await post('tool.use', stamp + 20, { toolCallId: ids[1], toolName: 'Bash', input: {}, output: 'success', success: true });
    await documentsPublished(target, session);
    expect((await read()).rows.map(row => row.id)).not.toContain(ids[1]);

    await saveSpore(target, `Pollination in ${query}`);
    await saveSpore(target, `Harvest in ${query}`);
    const answer = await mcp(target, 'myco_search', input) as unknown as SearchAnswer;
    expect(answer.hits).toHaveLength(2);
    expect(answer).toMatchObject({ mode: 'fts', fallback_reason: 'history' });
    const getInput = { op: 'get' as const, id: answer.hits[0]!.id };
    const fetched = await mcp(target, 'myco_spores', getInput);
    const readTurn = async () => (await mcp(target, 'myco_sessions', { op: 'get', id: session, prompt_id: prompt })).tools as { mycoActivity: { calls: (MycoActivity & { ordinal: number })[]; overflow: number } };
    expect((await readTurn()).mycoActivity).toEqual({ calls: [], overflow: 0 });

    const wrapped = (result: unknown) => JSON.stringify({ result });
    const blocks = (result: unknown) => [{ type: 'text', text: wrapped(result) }];
    const searchName = 'myco-myco_search';
    await post('tool.use', stamp + 21, { toolCallId: searchCallId, promptId: prompt, toolName: searchName, input, output: wrapped(answer), success: true });
    const largeHits = Array.from({ length: SEARCH_MAX_LIMIT }, (_, index) => ({ id: `spore-${index}-${'é'.repeat(50)}`, type: 'spore' as const }));
    const largeInput = { ...input, limit: SEARCH_MAX_LIMIT };
    const largeOutput = { ...answer, hits: largeHits.map(hit => ({ ...hit, summary: query.repeat(20) })) };
    await post('tool.use', stamp + 22, { toolCallId: crypto.randomUUID(), promptId: prompt, toolName: searchName,
      input: largeInput, output: JSON.stringify(largeOutput).slice(0, TOOL_OUTPUT_CAPTURE_CHARS), success: true });
    const argv = process.argv;
    const cursorInput = (() => {
      process.argv = ['node', 'myco', 'hook', 'post-tool-use', '--symbiont', 'cursor'];
      try {
        return normalizeHookInput({ conversation_id: session, tool_name: searchName, tool_input: largeInput, tool_output: JSON.stringify(blocks(largeOutput)) });
      } finally { process.argv = argv; }
    })();
    const cursorEvent = toolUseEvent({ agent: 'cursor', sessionId: session, stage: () => { throw new Error('unexpected blob'); }, version: '1' },
      cursorInput, { promptId: prompt });
    await post('tool.use', stamp + 23, cursorEvent.envelope.payload);
    await post('tool.use', stamp + 24, { ...cursorEvent.envelope.payload, toolCallId: crypto.randomUUID(), mycoResult: null }, 'invalid_field');
    await documentsPublished(target, session);
    const getOutputs = [
      JSON.stringify(blocks(fetched)),
      JSON.stringify({ content: blocks(fetched) }),
      JSON.stringify({ result_type: 'success', text_result_for_llm: wrapped(fetched) }),
      JSON.stringify({ structuredContent: { result: fetched } }),
      JSON.stringify([{ type: 'output_text', text: wrapped(fetched) }]),
    ];
    for (let index = 0; index < TURN_MYCO_ACTIVITY_LIMIT - 1; index += 1) {
      await post('tool.use', stamp + 25 + index, { toolCallId: crypto.randomUUID(), promptId: prompt, toolName: 'call_mcp_tool',
        input: { ServerName: 'myco', ToolName: 'myco_spores', Arguments: getInput },
        output: getOutputs[index % getOutputs.length], success: true });
    }
    await documentsPublished(target, session);
    const activity = (await readTurn()).mycoActivity;
    const large = activity.calls[1];
    if (large?.tool !== 'myco_search') throw new Error('missing large search activity');
    expect(large.droppedHits).toBeGreaterThan(0);
    expect(large.hits.length + (large.droppedHits ?? 0)).toBe(SEARCH_MAX_LIMIT);
    expect(activity).toEqual({ calls: [
      { ordinal: 1, tool: 'myco_search', query, type: 'spore', modeAsked: 'semantic', modeAnswered: answer.mode,
        fallbackReason: 'history', match: 'all', status: 'all', limit: 2, hits: answer.hits.map(({ id, type }) => ({ id, type })) },
      { ordinal: 2, tool: 'myco_search', query, type: 'spore', modeAsked: 'semantic', modeAnswered: answer.mode,
        fallbackReason: 'history', match: 'all', status: 'all', limit: SEARCH_MAX_LIMIT,
        hits: largeHits.slice(0, large.hits.length), droppedHits: large.droppedHits },
      ...Array.from({ length: TURN_MYCO_ACTIVITY_LIMIT - 2 }, (_, index) => ({ ordinal: index + 3, tool: 'myco_spores' as const, ...getInput })),
    ], overflow: 1 });
    const dashboard = await turn(target, session, prompt);
    expect(dashboard.status).toBe(200);
    expect(dashboard.body.tools.mycoActivity).toEqual(activity);
  },
};
