import { expect } from 'bun:test';
import { TURN_MYCO_ACTIVITY_LIMIT } from '@myco-server-worker/constants.js';
import { uuidv5 } from '@myco-server-worker/hash.js';
import { canonicalPromptId, canonicalRecordId } from '@goondocks/myco-shared/record-identity';
import { SEARCH_MAX_LIMIT, type SearchAnswer } from '@goondocks/myco-shared/search-types';
import { normalizeHookInput } from '@myco/hooks/normalize.js';
import { TOOL_OUTPUT_CAPTURE_CHARS } from '@myco/constants.js';
import { toolUseEvent } from '@myco/member/envelope.js';
import { blob, turn } from '../clients/capture.ts';
import { saveSpore } from '../clients/knowledge.ts';
import { event, mcp, owner, wake } from '../clients/requests.ts';
import { documentsPublished, type ParityScenario } from '../harness.ts';

const wrapped = (result: unknown) => JSON.stringify({ result });

/** Tool outcomes are read through turns; activity serves related sessions. */
export const sessionActivityParity: ParityScenario = {
  name: 'session activity: stored reasons, scoped keyset filters, prompt targets and success upgrade',
  async run(target) {
    const stamp = Date.now(), session = `parity-activity-${stamp}`, prompt = crypto.randomUUID();
    const toolName = 'myco-myco_search', toolCallId = crypto.randomUUID(), query = `orchard${stamp}`;
    const input = { query, type: 'spore', mode: 'semantic', status: 'all', match: 'all', limit: 2 };
    let at = stamp + 2;
    const post = (payload: Record<string, unknown>) => event(target, session, 'tool.use', { promptId: prompt, success: true, ...payload }, at++);
    const readTurn = async () => (await mcp(target, 'myco_sessions', { op: 'get', id: session, prompt_id: prompt })).tools as { mycoActivity: { calls: unknown[]; overflow: number } };
    await event(target, session, 'session.start', { agent: 'claude-code', startedAt: stamp });
    await event(target, session, 'prompt', { promptId: prompt, origin: 'user', text: 'Inspect activity' });
    await post({ toolCallId, toolName, input });
    await post({ toolCallId: crypto.randomUUID(), toolName: 'mcp__other__myco_search', input: {} });
    await post({ toolCallId: crypto.randomUUID(), toolName: 'Bash', input: {}, output: 'tool output', success: false, resultReason: 'reported' });
    await documentsPublished(target, session);
    const base = `/api/projects/${target.projectId}/sessions/${session}`;
    expect((await owner(target, base + '/activity')).body.rows).toEqual([]);
    expect((await owner(target, base + '/activity?tool=Bash')).status).toBe(400);
    expect((await owner(target, base + '/turns?filter=failed')).body.rows).toMatchObject([{ promptId: prompt, failedTools: 1, mycoCalls: 1 }]);
    expect((await readTurn()).mycoActivity).toEqual({ calls: [], overflow: 0 });

    await saveSpore(target, `Pollination in ${query}`);
    await saveSpore(target, `Harvest in ${query}`);
    const answer = await mcp(target, 'myco_search', input) as unknown as SearchAnswer;
    expect(answer.hits).toHaveLength(2);
    expect(answer).toMatchObject({ mode: 'fts', fallback_reason: 'history' });
    const getInput = { op: 'get', id: answer.hits[0]!.id };
    const fetched = await mcp(target, 'myco_spores', getInput);
    await post({ toolCallId, toolName, input, output: wrapped(answer) });
    const largeHits = Array.from({ length: SEARCH_MAX_LIMIT }, (_, index) => ({ id: `spore-${index}-${'é'.repeat(50)}`, type: 'spore' as const }));
    const largeInput = { ...input, limit: SEARCH_MAX_LIMIT };
    const largeOutput = { ...answer, hits: largeHits.map(hit => ({ ...hit, summary: query.repeat(20) })) };
    await post({ toolCallId: crypto.randomUUID(), toolName, input: largeInput, output: JSON.stringify(largeOutput).slice(0, TOOL_OUTPUT_CAPTURE_CHARS) });
    const argv = process.argv;
    process.argv = ['node', 'myco', 'hook', 'post-tool-use', '--symbiont', 'cursor'];
    try {
      const cursorInput = normalizeHookInput({ conversation_id: session, tool_name: toolName, tool_input: largeInput,
        tool_output: JSON.stringify([{ type: 'text', text: wrapped(largeOutput) }]) });
      const cursorEvent = toolUseEvent({ agent: 'cursor', sessionId: session, stage: () => { throw new Error('unexpected blob'); }, version: '1' }, cursorInput, { promptId: prompt });
      await post(cursorEvent.envelope.payload);
      const refusal = await fetch(`${target.url}/events`, { method: 'POST', headers: target.memberHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ ...cursorEvent.envelope, eventId: crypto.randomUUID(), payload: { ...cursorEvent.envelope.payload, mycoResult: null } }) });
      expect(await refusal.json()).toMatchObject({ persisted: false, code: 'invalid_field' });
    } finally { process.argv = argv; }
    await documentsPublished(target, session);
    const content = [{ type: 'text', text: wrapped(fetched) }];
    const getOutputs = [content, { content }, { result_type: 'success', text_result_for_llm: wrapped(fetched) },
      { structuredContent: { result: fetched } }, [{ type: 'output_text', text: wrapped(fetched) }]];
    for (let index = 0; index < TURN_MYCO_ACTIVITY_LIMIT - 1; index += 1) {
      await post({ toolCallId: crypto.randomUUID(), toolName: 'call_mcp_tool', input: { ServerName: 'myco', ToolName: 'myco_spores', Arguments: getInput },
        output: JSON.stringify(getOutputs[index % getOutputs.length]) });
    }
    await documentsPublished(target, session);
    const activity = (await readTurn()).mycoActivity;
    const large = activity.calls[1] as { hits: unknown[]; droppedHits: number };
    expect(large.droppedHits).toBeGreaterThan(0);
    expect(large.hits.length + large.droppedHits).toBe(SEARCH_MAX_LIMIT);
    const searched = { tool: 'myco_search', query, type: 'spore', modeAsked: 'semantic', modeAnswered: 'fts', fallbackReason: 'history', match: 'all', status: 'all' };
    expect(activity).toEqual({ calls: [
      { ordinal: 1, ...searched, limit: 2, hits: answer.hits.map(({ id, type }) => ({ id, type })) },
      { ordinal: 2, ...searched, limit: SEARCH_MAX_LIMIT, hits: largeHits.slice(0, large.hits.length), droppedHits: large.droppedHits },
      ...Array.from({ length: TURN_MYCO_ACTIVITY_LIMIT - 2 }, (_, index) => ({ ordinal: index + 3, tool: 'myco_spores', ...getInput })),
    ], overflow: 1 });
    expect((await turn(target, session, prompt)).body.tools.mycoActivity).toEqual(activity);
  },
};

export const mixedMycoActivity: ParityScenario = {
  name: 'session activity: hook and transcript copies share one ordered search result',
  async run(target) {
    const agent = 'claude-code', producer = { adapter: agent, version: '1' };
    const input = { query: 'orchard', mode: 'fts', limit: 2 };
    const hits = [{ id: 'spore-pears', type: 'spore' }, { id: 'spore-apples', type: 'spore' }];
    const getInput = { op: 'get', id: hits[0]!.id };
    for (const order of ['hook first', 'transcript first', 'older hook first']) {
      const session = crypto.randomUUID(), promptKey = crypto.randomUUID(), searchKey = crypto.randomUUID();
      const prompt = await canonicalPromptId(uuidv5, { scheme: 'claude-v2', sessionId: session, record: { owner: promptKey } });
      const toolCallId = await canonicalRecordId(uuidv5, { kind: 'tool-call', sessionId: session, source: { key: searchKey, block: 0 } });
      const post = (kind: string, payload: Record<string, unknown>) => event(target, session, kind, payload, Date.now(), target.projectId, { producer });
      const toolName = 'mcp__myco__myco_search';
      const mycoResult = order === 'hook first' ? { modeAnswered: 'fts', fallbackReason: null, hits } : undefined;
      const hook = async () => {
        await post('tool.use', { toolCallId, promptId: prompt, toolName, input, success: true, mycoResult, output: '{"result":' });
        await documentsPublished(target, session);
      };
      const searchOutput = order === 'hook first' ? 'Preview only' : wrapped({ mode: 'fts', hits });
      const calls = [[searchKey, toolName, input, searchOutput], ['native-get', 'mcp__myco__myco_spores', getInput, wrapped({ id: getInput.id })]] as const;
      const timestamp = new Date().toISOString();
      const bytes = new TextEncoder().encode([
        { type: 'user', promptId: promptKey, message: { content: 'Find the orchard spores' } },
        ...calls.flatMap(([id, name, args, content]) => [
          { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: args }] } },
          { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } },
        ]),
      ].map(line => JSON.stringify({ ...line, uuid: crypto.randomUUID(), timestamp })).join('\n') + '\n');
      const segment = { transcriptId: `tx_${crypto.randomUUID().replaceAll('-', '')}`, baseOffset: 0, length: bytes.byteLength, blob: await blob(target, bytes), agent };
      const publish = async () => { await post('transcript.segment', segment); await documentsPublished(target, session); };
      const read = () => mcp(target, 'myco_sessions', { op: 'get', id: session, prompt_id: prompt });
      await post('session.start', { agent, startedAt: Date.now() });
      if (order === 'transcript first') await publish();
      const before = order === 'transcript first' ? (await read()).tools : undefined;
      await hook();
      if (before === undefined) {
        expect((await mcp(target, 'myco_sessions', { op: 'get', id: session })).counts).toMatchObject({ mycoCalls: 1, userPrompts: 0 });
        await publish();
      }
      const { tools } = await read();
      expect({ order, tools }).toMatchObject({ order, tools: {
        myco: [{ tool: 'myco_search', op: null, count: 1 }, { tool: 'myco_spores', op: 'get', count: 1 }],
        mycoActivity: { calls: [{ ordinal: 1, tool: 'myco_search', hits }, { ordinal: 2, tool: 'myco_spores', ...getInput }], overflow: 0 },
      } });
      if (before !== undefined) expect(tools).toEqual(before);
      expect((await mcp(target, 'myco_sessions', { op: 'get', id: session })).counts).toMatchObject({ mycoCalls: 2, toolCalls: 2 });
      const reread = await owner(target, '/api/transcripts/reread', { method: 'POST', body: JSON.stringify({ projectId: target.projectId, sessionId: session }) });
      await wake(target);
      await documentsPublished(target, session);
      expect((await owner(target, `/api/transcripts/reread/${reread.body.job.id}`)).body.job).toMatchObject({ state: 'complete', rewound: 1 });
      expect((await read()).tools).toEqual(tools);
    }
  },
};
