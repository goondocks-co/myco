import { OUTSIDE_SESSION_WORDS } from '@goondocks/myco-shared/session-family';
import { documentTurnInput } from '@myco-server-worker/content/turn-material.js';
import { trimTurn } from '@myco-server-worker/core/turn-card-rules.js';
import { expect, test } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { turnLead } from '@myco-server-worker/read/turn-lead.js';
import { publishDocuments } from '@myco-server-worker/ingest/publish.js';
import { captureDocumentTranscript } from './helpers/document-stores.js';
import { envelope, memberPost, sqliteEnv } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import { issueMemberToken } from './helpers/member-token.js';
import { launchParentSession } from '@myco/member/session-lineage.js';

const instant = '2026-01-01T00:00:00Z';
const row = (type: string, payload: Record<string, unknown>) => ({ type, timestamp: instant, payload });
const message = (role: string, text: string) => row('response_item', { type: 'message', role, content: [{ type: 'text', text }] });
const call = (id: string, name: string) => row('response_item', { type: 'custom_tool_call', call_id: id, name, input: '' });
const done = (id: string) => row('response_item', { type: 'custom_tool_call_output', call_id: id, output: 'Success' });
const searchRequest = { query: 'result', mode: 'semantic' };
const searchHit = { id: 'spore-result', type: 'spore' };
const getRequest = { op: 'get', id: searchHit.id };
const resultText = (result: unknown) => [{ type: 'text', text: JSON.stringify({ result }) }];
const searchResult = { mode: 'fts', fallback_reason: 'provider_unavailable', hits: [searchHit] };
const searchAndGet = [['search', 'myco_search', searchRequest, searchResult], ['get', 'myco_spores', getRequest, { id: searchHit.id }]] as const;
const searchAndGetActivity = { overflow: 0, calls: [
  expect.objectContaining({ ordinal: 1, tool: 'myco_search', query: 'result', modeAsked: 'semantic',
    modeAnswered: 'fts', fallbackReason: 'provider_unavailable', hits: [searchHit] }),
  { ordinal: 2, tool: 'myco_spores', ...getRequest },
] };
const codex = [
  call('launch', 'spawn_agent'), done('launch'),
  row('event_msg', { type: 'task_started', turn_id: 'turn-a' }), message('user', '<environment_context>Initial environment</environment_context>'), message('user', '<relay sender="planner">Read the task</relay>'), message('user', '<environment_context>Injected environment</environment_context>'),
  call('script-a', 'exec'),
  ...['false', 'pwd', 'ls'].map((command, i) => row('event_msg', { type: 'item_completed', turn_id: 'turn-a',
    item: { type: 'CommandExecution', id: `command-${i}`, command, exit_code: i === 0 ? 1 : 0, aggregated_output: 'Command output' } })),
  done('script-a'), call('script-b', 'exec'),
  row('event_msg', { type: 'item_completed', turn_id: 'turn-a', item: { type: 'FileChange', id: 'change', status: 'completed', stdout: 'Success',
    changes: Object.fromEntries(['alpha', 'beta', 'gamma'].map(file => [`${file}.txt`, { type: 'add', content: file }])) } }),
  done('script-b'), message('assistant', 'Added the files'),
  row('event_msg', { type: 'task_complete', turn_id: 'turn-a' }), row('compacted', { message: 'compact context' }),
  row('event_msg', { type: 'task_started', turn_id: 'turn-b' }), message('user', '<relay sender="reviewer">Check the result</relay>'),
  call('resume-script', 'wait'), ...searchAndGet.map(([id, tool, args, result]) => row('event_msg', { type: 'item_completed', turn_id: 'turn-b',
    item: { type: 'McpToolCall', id, server: 'myco', tool, arguments: args, status: 'completed', result: { content: resultText(result) } } })),
  done('resume-script'), message('assistant', 'Checked'), row('event_msg', { type: 'task_complete', turn_id: 'turn-b' }),
];
const claude = [
  { type: 'user', uuid: 'person-a', promptId: 'prompt-a', message: { content: 'Write a file' } },
  { type: 'assistant', uuid: 'write', message: { content: [{ type: 'tool_use', id: 'write', name: 'Write', input: { file_path: 'alpha.txt', content: 'alpha' } }] } },
  { type: 'user', uuid: 'written', message: { content: [{ type: 'tool_result', tool_use_id: 'write', is_error: false, content: 'Saved' }] } },
  { type: 'assistant', uuid: 'delegate', message: { content: [{ type: 'tool_use', id: 'delegate', name: 'Agent', input: { prompt: 'Review the file' } }] } },
  { type: 'user', uuid: 'delegated', message: { content: [{ type: 'tool_result', tool_use_id: 'delegate', is_error: false, content: 'Reviewed' }] } },
  { type: 'user', uuid: 'compact', isCompactSummary: true, message: { content: 'A file was written' } },
  { type: 'user', uuid: 'reminder', isMeta: true, message: { content: '<system-reminder>Keep the workspace clean</system-reminder>' } },
  { type: 'user', uuid: 'person-b', promptId: 'prompt-b', message: { content: 'Read the memory' } },
  { type: 'assistant', uuid: 'recall', message: { content: [{ type: 'tool_use', id: 'recall', name: 'myco_search', input: { query: 'file' } }] } },
  { type: 'user', uuid: 'recalled', message: { content: [{ type: 'tool_result', tool_use_id: 'recall', is_error: true, content: 'Unavailable' }] } },
  ...searchAndGet.flatMap(([id, tool, input, result]) => [
    { type: 'assistant', uuid: id, message: { content: [{ type: 'tool_use', id, name: `mcp__myco__${tool}`, input }] } },
    { type: 'user', uuid: `result-${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content: resultText(result) }] } },
  ]),
  { type: 'assistant', uuid: 'reply', message: { content: [{ type: 'text', text: 'Read the spore' }] } },
].map(value => ({ ...value, timestamp: instant }));

for (const [agent, records, calls, edits] of [
  ['codex', codex, [4, 2], 3], ['claude-code', claude, [2, 3], 1],
] as const) test(`${agent}: captured transcript publishes truthful session numbers and turn ownership`, async () => {
  const fixture = sqliteEnv();
  const now = Date.now();
  const issued = await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine' }, now);
  const get = async (session: string, path = '') => {
    const response = await worker.fetch(await asOwner(fixture.db, `/api/projects/proj_1/sessions/${session}${path}`), { ...fixture.env, ...OWNER_ENV });
    expect(response.status).toBe(200);
    return response.json() as Promise<any>;
  };
  const mcp = async (args: Record<string, unknown>) => {
    const response = await worker.fetch(memberPost(issued.token, { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'myco_sessions', arguments: { project: 'proj_1', ...args } } }, '/mcp'), fixture.env);
    expect(response.status).toBe(200);
    return (await response.json() as any).result.structuredContent.result;
  };
  try {
    for (const parent of [undefined, 'parent-session']) {
      const session = parent === undefined ? 'person-session' : 'agent-session';
      const launchParentSessionId = launchParentSession(session, parent === undefined ? {} : { BAGGAGE: `gen_ai.conversation.id=${parent}` });
      const started = await worker.fetch(memberPost(issued.token, envelope({ eventId: crypto.randomUUID(), sessionId: session, kind: 'session.start', createdAt: now,
        payload: { agent, startedAt: now, launchParentSessionId } })), fixture.env);
      expect((await started.json() as { persisted: boolean }).persisted).toBe(true);
      const env = await captureDocumentTranscript(fixture.db, fixture.bucket, session, `tx_${(parent === undefined ? 'a' : 'b').repeat(32)}`,
        records.map(value => JSON.stringify(value)).join('\n') + '\n', now, 0, agent, 'proj_1');
      for (let pass = 0; pass < 20; pass++) {
        const result = await publishDocuments(env, now + 700_000, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
        if (!result.more) break;
      }
      const header = await get(session);
      const mcpSession = await mcp({ op: 'get', id: session });
      expect(mcpSession).toMatchObject({ counts: header.counts, turnCount: header.turns, prompt_count: header.promptEntries, toolsByName: header.metrics.tools });
      expect((await mcp({ op: 'list' })).sessions.find((entry: { id: string }) => entry.id === session)).toMatchObject({ tool_count: header.toolCalls });
      const turns = (await get(session, '/turns?origins=user,system,agent_dispatch,hook_injected,unknown')).rows;
      const unplaced = agent === 'codex' ? 1 : 0;
      expect(header).toMatchObject({ unplacedToolCalls: unplaced, scriptCalls: agent === 'codex' ? 3 : 0 });
      expect(header.counts).toMatchObject({ userPrompts: agent === 'codex' ? 0 : 2, toolCalls: calls[0] + calls[1] + unplaced, failedTools: 1, mycoCalls: agent === 'codex' ? 2 : 3, plans: 0, attachments: 0 });
      expect([header.turns, header.personTurns, header.nestedToolCalls]).toEqual([2, agent === 'codex' ? 0 : parent === undefined ? 2 : 1, agent === 'codex' ? 6 : 0]);
      expect(header.filesEdited).toBe(edits);
      expect(header.observedFilesEdited).toBe(edits);
      expect(header.fileEdits).toEqual({ state: 'unknown', observed: edits });
      expect(turns.map((turn: any) => [turn.origin, turn.toolCallCount])).toEqual(calls.map((count, index) => [parent !== undefined && index === 0 ? 'agent_dispatch' : agent === 'codex' ? 'system' : 'user', count]));
      const detail = await get(session, `/turns/${turns[0].promptId}`);
      if (agent === 'codex') {
        const byTool = [{ toolName: 'exec_command', count: 3 }, { toolName: 'apply_patch', count: 1 }];
        expect(header.metrics.tools).toEqual(expect.arrayContaining([...byTool, { toolName: 'spawn_agent', count: 1 }]));
        expect(detail.tools).toMatchObject({ total: 4, byTool });
        expect(await mcp({ op: 'get', id: session, prompt_id: turns[0].promptId })).toMatchObject({ tools: { total: 4, byTool } });
        const loose = (await get(session, '/unplaced-records')).rows as { kind: string; label: string }[];
        expect(loose.filter(entry => entry.kind === 'tool').map(entry => entry.label)).toEqual(['spawn_agent']);
      }
      const material = (await documentTurnInput(env, 'proj_1', session, turns[0].promptId))!;
      expect(material.steering).toEqual([]);
      expect(trimTurn(material).text).not.toContain('Injected environment');
      expect(trimTurn(material).text).not.toContain('Initial environment');
      expect(trimTurn(material).text).not.toContain('A file was written');
      if (agent === 'codex') expect(material.prompt).toBe('<relay sender="planner">Read the task</relay>');
      expect(detail.prompt.originSessionId).toBeNull();
      if (agent === 'codex') expect([detail.prompt.text, detail.prompt.envelope]).toEqual(['Read the task', { name: 'relay', attributes: 'sender="planner"' }]);
      const inspected = await get(session, `/turns/${turns[1].promptId}`);
      expect(inspected.tools.mycoActivity).toEqual(searchAndGetActivity);
      expect((await get(session, '/turns?origins=user')).rows.length).toBe(agent === 'codex' ? 0 : parent === undefined ? 2 : 1);
      expect((await get(session, '/files?kind=edited')).files.map((file: any) => file.path)).toEqual(agent === 'codex' ? ['alpha.txt', 'beta.txt', 'gamma.txt'] : ['alpha.txt']);
      // A lead this Project never captured is the one marker: the family names no id.
      expect((await get(session, '/family')).startedBy).toEqual(parent === undefined ? null : { outside: true });
    }
  } finally { fixture.sqlite.close(); }
});

test('each turn no person typed leads with what it was, from its own file read, notice and launch lineage', async () => {
  const fixture = sqliteEnv();
  const now = Date.now();
  const issued = await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine' }, now);
  const said = (uuid: string, text: string, opener: Record<string, unknown> = { promptSource: 'typed' }) => ({ type: 'user', uuid, promptId: `key-${uuid}`, ...opener, message: { content: text } });
  const read = (id: string, path: string, output: string) => [
    { type: 'assistant', uuid: id, message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: path } }] } },
    { type: 'user', uuid: `${id}-done`, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: output }] } }];
  const opening = 'Your task is in /work/task.md. Read that whole file now.';
  const transcript = [said('task', opening), ...read('read-task', '/work/task.md', '     1\t# Fix the flaky test\n     2\t\n     3\tDetails follow.'),
    said('notice', `<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "Run focused tests ${'測'.repeat(160)}" completed (exit code 0)</summary>\n</task-notification>`, { origin: { kind: 'task-notification' } }),
    said('note', '<hc from="t2">Plain note</hc>'),
    said('relay', '<hc from="t1">Your message is in /work/message.md. Read that whole file now.</hc>'), ...read('read-message', '/work/message.md', 'Stop after the first commit.\nThen report.')].map(value => ({ ...value, timestamp: instant }));
  const get = async (path: string) => (await worker.fetch(await asOwner(fixture.db, `/api/projects/proj_1/sessions/${path}`), { ...fixture.env, ...OWNER_ENV })).json() as Promise<any>;
  try {
    for (const parent of [undefined, 'parent-session']) {
      const session = parent === undefined ? 'unlaunched' : 'launched';
      await worker.fetch(memberPost(issued.token, envelope({ eventId: crypto.randomUUID(), sessionId: session, kind: 'session.start', createdAt: now,
        payload: { agent: 'claude-code', startedAt: now, launchParentSessionId: launchParentSession(session, parent === undefined ? {} : { BAGGAGE: `gen_ai.conversation.id=${parent}` }) } })), fixture.env);
      const tx = `tx_${(parent === undefined ? 'e' : 'f').repeat(32)}`, lines = transcript.map(value => JSON.stringify(value)).join('\n') + '\n';
      const publish = async (at: number) => { for (let pass = 0; pass < 20 && (await publishDocuments(env, at, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now })).more; pass++); };
      const env = await captureDocumentTranscript(fixture.db, fixture.bucket, session, tx, lines, now, 0, 'claude-code', 'proj_1');
      await publish(now + 700_000);
      const turns = (await get(`${session}/turns?origins=user,system,agent_dispatch,hook_injected,unknown`)).rows;
      expect(turns.map((turn: any) => turn.lead)).toEqual([parent === undefined ? null : 'Task from the launching agent: Fix the flaky test',
        expect.stringMatching(/^Background command finished: Run focused tests 測+ \(exit 0\)$/), 'Another agent: Plain note', `${parent === undefined ? 'Message' : 'From the launching agent'}: Stop after the first commit.`]);
      expect((await get(`${session}/turns/${turns[0].promptId}`)).prompt.text).toBe(opening);
      const mcp = await worker.fetch(memberPost(issued.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_sessions', arguments: { project: 'proj_1', op: 'get', id: session } } }, '/mcp'), fixture.env);
      expect((await mcp.json() as any).result.structuredContent.result.turns.rows.map((turn: any) => turn.lead)).toEqual(turns.map((turn: any) => turn.lead));
      // Untitled, a person's session is listed by its opening words; a launched one never by its launcher's hand-over. The tools list serves the lead.
      const listed = (await (await worker.fetch(await asOwner(fixture.db, '/api/sessions?project=proj_1'), { ...fixture.env, ...OWNER_ENV })).json() as any).rows.find((row: any) => row.sessionId === session);
      const tools = await (await worker.fetch(memberPost(issued.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'myco_sessions', arguments: { project: 'proj_1' } } }, '/mcp'), fixture.env)).json() as any;
      expect([listed.label, listed.lead, tools.result.structuredContent.result.sessions.find((row: any) => row.id === session).lead]).toEqual(parent === undefined ? [opening, null, null] : [`Launched by ${OUTSIDE_SESSION_WORDS}`, turns[0].lead, turns[0].lead]);
      // A read that later failed is no longer the turn's file: its lead falls back to the speaker and line.
      await captureDocumentTranscript(fixture.db, fixture.bucket, session, tx, JSON.stringify({ type: 'user', uuid: 'read-message-failed', timestamp: instant,
        message: { content: [{ type: 'tool_result', tool_use_id: 'read-message', is_error: true, content: 'Permission denied' }] } }) + '\n', now + 800_000, new TextEncoder().encode(lines).byteLength, 'claude-code', 'proj_1');
      await publish(now + 1_500_000);
      expect((await get(`${session}/turns?origins=agent_dispatch`)).rows.at(-1).lead).toBe('Another agent: Your message is in /work/message.md. Read that whole file now.');
    }
    expect(turnLead({ promptId: 'p', origin: 'system', preview: '<task-notification> <task-id>b1</task-id> <tool-use-id>t', leadFacts: null }, { agent: null, launched: false, openedByAnother: false, openingTurn: null })).toBe('System: task notification');
  } finally { fixture.sqlite.close(); }
});
