import { enterProjects } from './helpers/projects.js';
import { readFileSync } from 'node:fs';
import { documentTurnInput } from '@myco-server-worker/content/turn-material.js';
import { trimTurn } from '@myco-server-worker/core/turn-card-rules.js';
import { expect, test } from 'bun:test';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { titleSession } from '@myco-server-worker/core/titling.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { CARD_REPORT_ACTION } from '@myco-server-worker/core/run-postconditions.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { cardWorker, fakeCard, DAY, HOUR } from './helpers/learning-stages.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';
import worker from '@myco-server-worker/index.js';
import { turnLead } from '@myco-server-worker/read/turn-lead.js';
import { publishDocuments } from '@myco-server-worker/ingest/publish.js';
import { captureDocumentTranscript, withDocumentStores } from './helpers/document-stores.js';
import { envelope, memberPost, sqliteEnv, memoryBlobStore } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import { issueMemberToken } from './helpers/member-token.js';
import { launchParentSession } from '@myco/member/session-lineage.js';
import { documentCounters, listSessionTurns } from '@myco-server-worker/read/document-catalog.js';
import { sessionEvidence } from '@myco-server-worker/read/session-evidence.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { documentTurnDetail } from '@myco-server-worker/content/session-turns.js';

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

test('plugin, Copilot, and Pi result shapes publish search and get on their originating turn', async () => {
  const fixture = sqliteEnv();
  const now = Date.now();
  const records = (agent: string) => readFileSync(new URL(`../fixtures/${agent}-parse-basic.jsonl`, import.meta.url), 'utf8')
    .trimEnd().split('\n').map(line => JSON.parse(line));
  try {
    for (const [index, agent] of ['cline', 'opencode', 'copilot', 'pi'].entries()) {
      const fixtureRows = records(agent);
      const calls = searchAndGet.map(([id, name, input, result]) => ({ id, name: `myco-${name}`, input, output: resultText(result)[0]!.text }));
      let replay: unknown[];
      if (agent === 'copilot') {
        const [prompt, assistant, , , complete] = fixtureRows;
        replay = [prompt, { ...assistant, data: { ...assistant.data, toolRequests: calls.map(({ id, name, input }) => ({
          ...assistant.data.toolRequests[0], toolCallId: id, name, arguments: input,
        })) } }, ...calls.map(({ id, output }) => ({ ...complete, data: { ...complete.data, toolCallId: id, result: { content: output } } }))];
      } else if (agent === 'pi') {
        const [header, prompt, assistant, complete] = fixtureRows;
        replay = [header, prompt, ...calls.flatMap(({ id, name, input, output }) => [
          { ...assistant, id: `call-${id}`, message: { ...assistant.message, content: [{ ...assistant.message.content[0], id, name, arguments: input }] } },
          { ...complete, id: `result-${id}`, message: { ...complete.message, toolCallId: id, toolName: name, content: [{ type: 'text', text: output }] } },
        ])];
      } else {
        const [header, prompt, tool] = fixtureRows;
        replay = [header, prompt, ...calls.map(({ name, input, output }) => ({ ...tool, name, input, output }))];
      }
      const env = await captureDocumentTranscript(fixture.db, fixture.bucket, agent, `tx_${String(index + 1).repeat(32)}`,
        replay.map(row => JSON.stringify(row)).join('\n') + '\n', now, 0, agent, 'proj_1');
      await publishDocuments(env, now + 700_000, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
      const scope = { projectId: 'proj_1' };
      const turns = await listSessionTurns(fixture.db, scope, agent, { origins: ['user'], limit: 1 });
      const detail = await documentTurnDetail(env, scope, agent, turns.rows[0]!.promptId);
      expect({ agent, activity: detail?.tools.mycoActivity }).toEqual({ agent, activity: searchAndGetActivity });
    }
  } finally { fixture.sqlite.close(); }
});

test('Cursor numbers distinguish unseen tools and edits from zero, and count the tool calls its hooks reported', async () => {
  const fixture = sqliteEnv();
  try {
    const env = await captureDocumentTranscript(fixture.db, fixture.bucket, 'unseen-session', `tx_${'d'.repeat(32)}`,
      JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>Read the task</user_query>' }] } }) + '\n',
      Date.now(), 0, 'cursor', 'proj_1');
    await publishDocuments(env, Date.now() + 700_000, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
    const response = await worker.fetch(await asOwner(fixture.db, '/api/projects/proj_1/sessions/unseen-session'), { ...fixture.env, ...OWNER_ENV });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ filesEdited: 0, observedFilesEdited: 0, fileEdits: { state: 'not_visible' },
      counts: { toolCalls: 0, failedTools: 0, mycoCalls: 0 },
      visibility: { toolCalls: 'not_visible', failedTools: 'not_visible', mycoCalls: 'not_visible', filesEdited: 'not_visible' } });
    const reported = { ...(await documentCounters(fixture.db, { projectId: 'proj_1' }, 'unseen-session'))!, toolCalls: 3, failedTools: 1 };
    expect(sessionEvidence('cursor', reported)).toMatchObject({ toolCalls: 3, failedTools: 1, mycoCalls: 0, fileEdits: { state: 'not_visible' }, visibility: { toolCalls: 'recorded', failedTools: 'recorded', mycoCalls: 'recorded' } });
  } finally { fixture.sqlite.close(); }
});

test('captured launch lineage assigns only the opening turn to another agent', async () => {
  const fixture = sqliteEnv();
  try {
    const issued = await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine' }, Date.now());
    let createdAt = Date.now();
    for (const [kind, payload] of [
      ['session.start', { agent: 'windsurf', launchParentSessionId: launchParentSession('hook-session', { BAGGAGE: 'gen_ai.conversation.id=parent-session' }) }],
      ['prompt', { promptId: crypto.randomUUID(), text: 'Read the task', origin: 'user' }],
      ['prompt', { promptId: crypto.randomUUID(), text: 'A person follows up', origin: 'user' }],
    ] as const) {
      const response = await worker.fetch(memberPost(issued.token, envelope({ eventId: crypto.randomUUID(), sessionId: 'hook-session', kind, payload, createdAt: createdAt++ })), fixture.env);
      expect((await response.json() as { persisted: boolean }).persisted).toBe(true);
    }
    await publishDocuments(fixture.serverEnv, Date.now(), { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
    const response = await worker.fetch(await asOwner(fixture.db, '/api/projects/proj_1/sessions/hook-session/turns?origins=user'), { ...fixture.env, ...OWNER_ENV });
    expect(response.status).toBe(200);
    expect((await response.json() as { rows: { origin: string; preview: string }[] }).rows).toMatchObject([{ origin: 'user', preview: 'A person follows up' }]);
    const all = await worker.fetch(await asOwner(fixture.db, '/api/projects/proj_1/sessions/hook-session/turns?origins=user,agent_dispatch'), { ...fixture.env, ...OWNER_ENV });
    const turns = (await all.json() as { rows: { promptId: string; origin: string }[] }).rows;
    expect(turns.map(turn => turn.origin)).toEqual(['agent_dispatch', 'user']);
    const head = await worker.fetch(await asOwner(fixture.db, `/api/projects/proj_1/sessions/hook-session/turns/${turns[0]!.promptId}`), { ...fixture.env, ...OWNER_ENV });
    expect(await head.json()).toMatchObject({ prompt: { origin: 'agent_dispatch' } });
    const session = await worker.fetch(await asOwner(fixture.db, '/api/projects/proj_1/sessions/hook-session'), { ...fixture.env, ...OWNER_ENV });
    expect(await session.json()).toMatchObject({ personTurns: 1, turns: 2 });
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
      expect([listed.label, listed.lead, tools.result.structuredContent.result.sessions.find((row: any) => row.id === session).lead]).toEqual(parent === undefined ? [opening, null, null] : ['Launched by a session not in this Project', turns[0].lead, turns[0].lead]);
      // A read that later failed is no longer the turn's file: its lead falls back to the speaker and line.
      await captureDocumentTranscript(fixture.db, fixture.bucket, session, tx, JSON.stringify({ type: 'user', uuid: 'read-message-failed', timestamp: instant,
        message: { content: [{ type: 'tool_result', tool_use_id: 'read-message', is_error: true, content: 'Permission denied' }] } }) + '\n', now + 800_000, new TextEncoder().encode(lines).byteLength, 'claude-code', 'proj_1');
      await publish(now + 1_500_000);
      expect((await get(`${session}/turns?origins=agent_dispatch`)).rows.at(-1).lead).toBe('Another agent: Your message is in /work/message.md. Read that whole file now.');
    }
    expect(turnLead({ promptId: 'p', origin: 'system', preview: '<task-notification> <task-id>b1</task-id> <tool-use-id>t', leadFacts: null }, { agent: null, launched: false, openingTurn: null })).toBe('System: task notification');
  } finally { fixture.sqlite.close(); }
});

test('parent-bearing and person sessions title and learn their three instructions', async () => {
  for (const parent of [undefined, 'parent-session']) await withDocumentStores(async db => {
    const now = Date.now();
    const harness = await cardWorker(db, now);
    const session = parent === undefined ? 'person-work' : 'delegated-work';
    await ensureMember(db, 'member', now, 'member');
    await enterProjects(db, 'member', 'project');
    const issued = await issueMemberToken(db, { memberId: 'member', machineId: 'machine' }, now);
    const started = await worker.fetch(memberPost(issued.token, envelope({ eventId: crypto.randomUUID(), sessionId: session,
      kind: 'session.start', createdAt: now, payload: { agent: 'codex', startedAt: now - DAY,
        launchParentSessionId: launchParentSession(session, parent === undefined ? {} : { BAGGAGE: `gen_ai.conversation.id=${parent}` }) } }),
      '/events', { [PROJECT_HEADER]: 'project' }), harness.bindings);
    expect((await started.json() as { persisted: boolean }).persisted).toBe(true);
    const instructions = ['Inspect the query', 'Replace the slow query', 'Verify the new query'];
    const records = instructions.flatMap((text, index) => {
      const timestamp = new Date(now - DAY + index * 1000).toISOString();
      const event = (type: string) => ({ type: 'event_msg', timestamp, payload: { type, turn_id: `turn-${index}` } });
      const prompt = parent === undefined ? text : `<subagent_notification>${text}</subagent_notification>`;
      return [event('task_started'), { ...message('user', prompt), timestamp },
        { ...message('assistant', 'Rejected the slow query and verified its replacement'), timestamp }, event('task_complete')];
    });
    const env = await captureDocumentTranscript(db, harness.bindings.BUCKET, session, `tx_${'e'.repeat(32)}`,
      records.map(record => JSON.stringify(record)).join('\n') + '\n', now, 0, 'codex');
    await publishDocuments(env, now + HOUR, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
    const ended = await worker.fetch(memberPost(issued.token, envelope({ eventId: crypto.randomUUID(), sessionId: session, kind: 'session.end',
      createdAt: now, payload: { endedAt: now } }), '/events', { [PROJECT_HEADER]: 'project' }), harness.bindings);
    expect((await ended.json() as { persisted: boolean }).persisted).toBe(true);
    let material = '';
    harness.env.completionProvider = async () => ({ model: '@cf/openai/gpt-oss-20b', complete: async request => {
      material = request.messages.map(message => message.content).join('\n');
      return { text: JSON.stringify({ title: 'Improved the query', summary: 'Inspected, replaced and verified the query.' }), usage: null };
    } });
    const pending: Promise<void>[] = [];
    harness.env.afterResponse = work => { pending.push(work()); };
    expect(await titleSession(harness.env, { projectId: 'project', sessionId: session, now: now + HOUR, origin: 'https://myco.test' }))
      .toMatchObject({ outcome: 'dispatched' });
    await Promise.all(pending);
    for (const instruction of instructions) expect(material).toContain(instruction);
    expect(material).toContain(parent === undefined ? '[Person]' : '[Another agent]');
    const header = await harness.call(issued.token, 'myco_sessions', { project: 'project', op: 'get', id: session });
    expect(header).toMatchObject({ title: 'Improved the query', summary: 'Inspected, replaced and verified the query.',
      turnCount: 3, counts: { prompts: 3, userPrompts: parent === undefined ? 3 : 0 } });
    const cards = await harness.poll(now + HOUR);
    if (!cards.claimed) throw new Error(`No card run: ${cards.reason}`);
    expect(cards.run.task).toBe('turn-cards');
    const input = await harness.call(cards.run.runToken, 'myco_run_cards', { op: 'material' }) as { revision: string; turns: { turn_key: string; input: string }[] };
    expect(input.turns).toHaveLength(3);
    for (const turn of input.turns) await harness.call(cards.run.runToken, 'myco_run_cards', { op: 'get', turn_key: turn.turn_key });
    expect(await harness.call(cards.run.runToken, 'myco_run_cards', { op: 'write', revision: input.revision,
      cards: input.turns.map(turn => ({ turns: [turn.turn_key], ...fakeCard(turn.input) })) })).toMatchObject({ written: 3 });
    await harness.call(cards.run.runToken, 'myco_run', { op: 'report', action: CARD_REPORT_ACTION, summary: 'Carded the instructions', audit: RUN_AUDIT });
    expect(await endLeasedRun(harness.env, { principal: harness.principal, now: now + HOUR + 1 },
      { projectId: 'project', runId: cards.run.id, attemptId: cards.run.attemptId, status: 'completed' })).toEqual({ ended: true, status: 'completed' });
    const learning = await harness.poll(now + HOUR + 2);
    if (!learning.claimed) throw new Error(`No extraction run: ${learning.reason}`);
    expect(learning.run.task).toBe('extract-curate');
    const learned = await harness.call(learning.run.runToken, 'myco_run_learning', { op: 'material' }) as { session_id: string; cards: unknown[] };
    expect(learned.session_id).toBe(session);
    expect(learned.cards).toHaveLength(3);
    expect(await harness.call(learning.run.runToken, 'myco_run_learning', { op: 'complete', handoff: '' })).toEqual({ completed: true, covered: 3 });
  });
});

test('typed Claude wrappers publish as system turns outside the person filter', async () => {
  const fixture = sqliteEnv();
  try {
    const text = readFileSync(new URL('../fixtures/claude-siblings/typed-wrapper.jsonl', import.meta.url), 'utf8');
    const env = await captureDocumentTranscript(fixture.db, fixture.bucket, 'typed-wrapper', `tx_${'e'.repeat(32)}`, text, Date.now(), 0, 'claude-code', 'proj_1');
    await publishDocuments(env, Date.now() + HOUR, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
    const get = async (suffix: string) => (await worker.fetch(await asOwner(fixture.db, `/api/projects/proj_1/sessions/typed-wrapper${suffix}`), { ...fixture.env, ...OWNER_ENV })).json() as Promise<any>;
    expect(await get('')).toMatchObject({ personTurns: 3, turns: 6, counts: { userPrompts: 3 } });
    const people = (await get('/turns?origins=user')).rows;
    expect(people.map((turn: any) => turn.preview)).toEqual(['Review the change', 'Explain <relay>this tag</relay> in the prompt', '<bash-input>pwd</bash-input>']);
    const system = (await get('/turns?origins=system')).rows;
    expect(system.map((turn: any) => turn.origin)).toEqual(['system', 'system', 'system']);
    expect((await get(`/turns/${system[0].promptId}`)).prompt).toMatchObject({ origin: 'system', promptKind: 'unrecognized' });
  } finally { fixture.sqlite.close(); }
});

test('unrecognized harness wrappers preserve person counts and empty wrappers open no turn', async () => {
  const fixture = sqliteEnv();
  try {
    const agentMessage = '<relay from="worker-2">Check the result</relay>';
    const partial = agentMessage + ' then explain the tag';
    for (const [agent, people, turns, personEntries, wrappers] of [
      ['claude-code', 5, 7, 5, ['<bash-input>pwd</bash-input>', '<user-prompt-submit-hook>context</user-prompt-submit-hook>', '<scheduled-task>context</scheduled-task>', '<note/>']],
      ['codex', 2, 3, 2, ['<user_shell_command>pwd</user_shell_command>', '<turn_aborted>interrupted</turn_aborted>', '<note/>']],
      ['codex', 3, 4, 3, [agentMessage, partial]],
      ['claude-code', 3, 4, 3, [agentMessage, partial]],
    ] as const) {
      const session = `${agent}-${people}`;
      const hasAgentMessage = wrappers.some(text => text === agentMessage);
      const texts = [...Array.from({ length: people - Number(hasAgentMessage) }, (_, i) => `Person instruction ${i}`), ...wrappers];
      const records = agent === 'codex' ? texts.flatMap((text, i) => [row('event_msg', { type: 'task_started', turn_id: `task-${i}` }), message('user', text)])
        : texts.map((text, i) => ({ type: 'user', uuid: `record-${i}`, promptId: `prompt-${i}`, timestamp: instant,
          ...(hasAgentMessage ? { promptSource: text === agentMessage ? 'system' : 'typed' } : {}), message: { content: text } }));
      const env = await captureDocumentTranscript(fixture.db, fixture.bucket, session, `tx_${crypto.randomUUID().replaceAll('-', '')}`, records.map(record => JSON.stringify(record)).join('\n') + '\n', Date.now(), 0, agent, 'proj_1');
      await publishDocuments(env, Date.now() + HOUR, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
      const response = await worker.fetch(await asOwner(fixture.db, `/api/projects/proj_1/sessions/${session}`), { ...fixture.env, ...OWNER_ENV });
      expect(await response.json()).toMatchObject({ personTurns: people, turns, counts: { userPrompts: personEntries } });
      if (hasAgentMessage) {
        const get = async (suffix: string) => (await worker.fetch(await asOwner(fixture.db, `/api/projects/proj_1/sessions/${session}${suffix}`), { ...fixture.env, ...OWNER_ENV })).json() as Promise<any>;
        const [sent] = (await get('/turns?origins=agent_dispatch')).rows;
        expect((await get(`/turns/${sent.promptId}`)).prompt).toMatchObject({ origin: 'agent_dispatch',
          text: 'Check the result', envelope: { name: 'relay', attributes: 'from="worker-2"' } });
        expect((await get('/turns?origins=user')).rows.at(-1)).toMatchObject({ preview: partial, origin: 'user' });
      }
    }
  } finally { fixture.sqlite.close(); }
});

test('transcript agent instructions reopen an ended session and a self launch parent is refused', async () => {
  const fixture = sqliteEnv();
  const now = Date.now();
  try {
    const issued = await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine' }, now);
    const post = (kind: string, payload: unknown) => worker.fetch(memberPost(issued.token, envelope({ eventId: crypto.randomUUID(), sessionId: 'reopen', kind, createdAt: now, payload })), fixture.env);
    expect(await (await post('session.start', { agent: 'codex', launchParentSessionId: 'reopen' })).json()).toMatchObject({ persisted: false, code: 'invalid_field' });
    await post('session.start', { agent: 'codex', launchParentSessionId: 'parent' });
    await post('session.end', { endedAt: now - 1000 });
    const records = [row('event_msg', { type: 'task_started', turn_id: 'task' }), message('user', '<subagent_notification>Review the change</subagent_notification>')].map(value => ({ ...value, timestamp: new Date(now).toISOString() }));
    const env = await captureDocumentTranscript(fixture.db, fixture.bucket, 'reopen', `tx_${'f'.repeat(32)}`, records.map(record => JSON.stringify(record)).join('\n') + '\n', now, 0, 'codex', 'proj_1');
    await publishDocuments(env, now + HOUR, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
    const response = await worker.fetch(await asOwner(fixture.db, '/api/projects/proj_1/sessions/reopen'), { ...fixture.env, ...OWNER_ENV });
    expect(await response.json()).toMatchObject({ session: { endedAt: null, startedBy: { outside: true } }, turns: 1, personTurns: 0 });
  } finally { fixture.sqlite.close(); }
});

test('reported Codex errors reach the failure count and filter, and a drifted session total returns to its calls', async () => {
  const fixture = sqliteEnv();
  try {
    for (const sameCall of [false, true]) {
      const records = [row('event_msg', { type: 'task_started', turn_id: 'task' }), message('user', 'Find the requested string'),
        row('response_item', { type: 'function_call', call_id: 'command', name: 'exec_command', arguments: '{"cmd":"grep missing file"}' }),
        ...(sameCall ? [row('event_msg', { type: 'item_completed', turn_id: 'task', item: { type: 'CommandExecution', id: 'command', command: 'grep missing file', exit_code: 1, status: 'failed', aggregated_output: 'No match' } })] : []),
        row('response_item', { type: 'function_call_output', call_id: 'command', output: 'Process exited with code 1\nOutput:\nNo match' }),
        ...(!sameCall ? [row('response_item', { type: 'function_call', call_id: 'shell', name: 'shell', arguments: '{"command":"grep missing file"}' }),
          row('response_item', { type: 'function_call_output', call_id: 'shell', output: JSON.stringify({ output: 'No match', metadata: { exit_code: 1 } }) })] : []),
        row('event_msg', { type: 'task_started', turn_id: 'unanswered' }), message('user', 'Check the directory'), call('missing', 'Read'),
      ];
      const session = sameCall ? 'same-call' : 'noisy';
      const env = await captureDocumentTranscript(fixture.db, fixture.bucket, session, `tx_${crypto.randomUUID().replaceAll('-', '')}`, records.map(record => JSON.stringify(record)).join('\n') + '\n', Date.now(), 0, 'codex', 'proj_1');
      await publishDocuments(env, Date.now() + HOUR, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
      const get = async (suffix: string) => (await worker.fetch(await asOwner(fixture.db, `/api/projects/proj_1/sessions/${session}${suffix}`),
        { ...fixture.env, ...OWNER_ENV })).json() as Promise<any>;
      const failures = sameCall ? 1 : 2;
      const [failed, missing] = (await get('/turns?origins=user&order=asc')).rows;
      expect([failed.failedTools, missing.failedTools]).toEqual([failures, 0]);
      expect((await get(`/turns/${missing.promptId}`)).tools).toMatchObject({ total: 1, failed: 0, failures: [] });
      const checkTotal = async (unplaced = 0) => {
        const { rows } = await get('/turns?origins=user');
        expect(await get('')).toMatchObject({ failedTools: failures + unplaced, unplacedFailedTools: unplaced,
          counts: { failedTools: rows.reduce((sum: number, turn: { failedTools: number }) => sum + turn.failedTools, unplaced) } });
      };
      if (sameCall) {
        await fixture.db.prepare('UPDATE session_documents SET failed_tools=failed_tools+3 WHERE session_id=?1').bind(session).run();
        for (let pass = 0; pass < 2; pass++) {
          await catchUpProjections(fixture.db);
          await checkTotal();
        }
      } else {
        const now = Date.now();
        await enterProjects(fixture.db, 'member', 'proj_1');
        const { token } = await issueMemberToken(fixture.db, { memberId: 'member', machineId: 'machine' }, now);
        for (const [toolName, result] of [['Read', { promptId: failed.promptId, success: true }], ['Reported', { success: true, reportedError: true }],
          ['Unanswered', { success: false, resultReason: 'no_result' }]] as const) {
          const response = await worker.fetch(memberPost(token, envelope({ eventId: crypto.randomUUID(), sessionId: session, kind: 'tool.use', createdAt: now,
            payload: { toolCallId: crypto.randomUUID(), toolName, input: {}, ...result } })), fixture.env);
          expect(await response.json()).toMatchObject({ persisted: true });
        }
        await publishDocuments(env, now + HOUR, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
        // The call no turn holds is in the session's total, so its failure is too.
        await checkTotal(1);
        expect((await get('/unplaced-records')).rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ label: 'Reported', failed: true }), expect.objectContaining({ label: 'Unanswered', failed: false }),
        ]));
      }
      expect((await get('/turns?origins=user&filter=failed')).rows).toMatchObject([{ promptId: failed.promptId, failedTools: failures }]);
      const detail = await get(`/turns/${failed.promptId}`);
      expect(detail.tools.failed).toBe(failures);
      expect(detail.tools.failures).toHaveLength(failures);
    }
  } finally { fixture.sqlite.close(); }
});
