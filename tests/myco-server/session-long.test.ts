import { addPlugins, HYPHA, ROUTR } from '../helpers/plugins.js';
import { encodeCard, renderCard } from '@goondocks/myco-shared/turn-card';
import { readPageChunk } from '@myco-server-worker/content/document-reader.js';
import { encodePageChunk } from '@myco-server-worker/content/document.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { prepareDerivedStream } from '@myco-server-worker/core/registered-content.js';
import { blobObjectKeySql } from '@myco-server-worker/core/blob-objects.js';
import type { ChunkRow } from '@myco-server-worker/content/document-reader.js';
import { expect, test } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { publishDocuments } from './helpers/capture.js';
import { locatePrompts } from '@myco-server-worker/ingest/document-locators.js';
import { ingestEvent } from './helpers/capture.js';
import { cardWriteStatement, NONE_CARD } from '@myco-server-worker/core/turn-cards.js';
import { sessionProgressStatement } from '@myco-server-worker/db/learning/progress.js';
import { commit } from '@myco-server-worker/db/index.js';
import { asOwner, OWNER_ENV, LINKED_SUB } from './helpers/owner.js';
import { captureDocumentTranscript, withDocumentStores } from './helpers/document-stores.js';
import { envelope, memoryBlobStore, recordingLimiter, uuid } from './helpers/fixtures.js';
import type { CatalogTurnRow } from '@myco-server-worker/read/document-catalog.js';
import { type DocumentTurnDetail } from '@myco-server-worker/content/session-turns.js';
import { singleTurnMaterial } from '@myco-server-worker/content/single-turn-material.js';

const line = (type: string, payload: Record<string, unknown>, timestamp?: string) => JSON.stringify({ type, payload, timestamp }) + '\n';
const user = (turn: string, timestamp?: string) => line('turn_context', { turn_id: turn })
  + line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: turn }] }, timestamp);
const output = (id: string) => line('response_item', { type: 'function_call_output', call_id: id, output: 'ok' });
/** The command lines of the wide turn's calls, by their place in it. */
const COMMANDS: Readonly<Record<number, string>> = { 6: 'routr launch --name a && routr wait --name a', 7: 'echo "routr stop"', 8: 'myco server update', 155: 'routr stop --name private-words',
  156: 'routr send; routr inbox; routr usage; routr team; routr record' };
const limits = () => ({ calls: 500, deadline: Date.now() + 60_000, clock: Date.now });

test('long-session routes keep exact rollups across sealed pages, late outcomes and file filters on native and D1', async () => {
  await withDocumentStores(async (db, target) => {
    const blobs = memoryBlobStore(), now = Date.now() - 3_600_000;
    await addPlugins(db, HYPHA, ROUTR);
    let text = user('wide', new Date(now - 30_000).toISOString());
    for (let i = 0; i < 160; i += 1) {
      const name = i === 0 ? 'apply_patch' : i === 1 ? 'Read' : i < 4 ? 'mcp__myco__myco_spores'
        : i < 6 ? 'mcp__plugin_hypha_hypha__create_task' : COMMANDS[i] !== undefined ? 'exec_command' : `tool${i % 10}`;
      text += line('response_item', i === 0
        ? { type: 'custom_tool_call', call_id: `c${i}`, name, input: '*** Begin Patch\n*** Add File: edited.ts\n+ok\n*** End Patch' }
        : { type: 'function_call', call_id: `c${i}`, name, arguments: JSON.stringify({ op: 'save', cmd: COMMANDS[i], path: i === 1 ? 'read.ts' : i === 150 ? 'late-read.ts' : undefined, padding: 'x'.repeat(56_000) }) });
      if (i !== 3 && i !== 159) text += output(`c${i}`);
    }
    text += line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'closing reply past the head pages' }] });
    text += user('last', new Date(now - 10_000).toISOString());
    const transcript = 'tx_' + 'a'.repeat(32);
    const env = await captureDocumentTranscript(db, blobs, 'long', transcript, text, now, 0, 'codex');
    for (let pass = 0; pass < 30; pass += 1) if (!(await publishDocuments(env, now + 1_800_000, limits())).more) break;
    const first = (await db.prepare(`SELECT prompt_id FROM session_prompts WHERE session_id='long' AND preview='wide'`).first<{ prompt_id: string }>())!.prompt_id;
    await captureDocumentTranscript(db, blobs, 'long', transcript, user('middle', new Date(now - 20_000).toISOString()), now + 30_000, Buffer.byteLength(text), 'codex');
    const token = await db.prepare(`SELECT created_by_token_id AS id FROM sessions WHERE session_id='long'`).first<{ id: string }>();
    expect((await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: token!.id, bodyBytes: 1, now },
      envelope({ eventId: uuid(901), sessionId: 'long', kind: 'tool.failure', createdAt: now + 1,
        payload: { toolCallId: uuid(902), promptId: first, toolName: 'exec_command', input: { command: 'routr check report.md' }, success: false, errorMessage: 'command failed' } }), env)).persisted, target).toBe(true);
    await publishDocuments(env, now + 1_800_001, limits());
    await db.prepare(`UPDATE members SET role='admin',github_id=? WHERE id='member'`).bind(LINKED_SUB).run();
    const bindings = { MYCO_DB: db, BUCKET: blobs, ...OWNER_ENV, SOURCE_LIMIT: recordingLimiter(), TOKEN_LIMIT: recordingLimiter() };
    const sessionsPath = '/api/projects/project/sessions';
    const base = sessionsPath + '/long';
    const get = async <T,>(path: string, session = 'long') => {
      const response = await worker.fetch(await asOwner(db, `${sessionsPath}/${session}${path}`), bindings);
      expect(response.status, target + path).toBe(200);
      return response.json() as Promise<T>;
    };
    const list = () => get<{ rows: CatalogTurnRow[] }>('/turns');
    const wide = (await list()).rows[0]!;
    expect(wide, target).toMatchObject({ toolCallCount: 161, failedTools: 1, mycoCalls: 2, headline: null,
      toolRollup: { filesEdited: 1, firstError: 'command failed', myco: [{ name: 'myco_spores:save', count: 2, failed: 0 }] } });
    expect(wide.toolsUsed, target).toEqual({ hypha: 2, routr: 9, myco: 3 });
    expect(wide.toolRollup!.actions, target).toEqual([{ name: 'hypha/create_task', count: 2, failed: 0 }, { name: 'myco/server update', count: 1, failed: 0 },
      { name: 'routr/check', count: 1, failed: 1 }, ...['inbox', 'launch', 'record', 'send', 'stop', 'team', 'usage', 'wait'].map(action => ({ name: `routr/${action}`, count: 1, failed: 0 }))]);
    expect(wide.toolRollup!.told, target).toEqual({ mcp__myco__myco_spores: 2, mcp__plugin_hypha_hypha__create_task: 2, exec_command: 5 });
    expect(wide.toolRollup!.tools.length, target).toBe(9);
    expect(wide.toolRollup!.tools.reduce((n, row) => n + row.count, 0), target).toBe(161);
    expect((await db.prepare(`SELECT page FROM session_pages WHERE owner=? ORDER BY page DESC LIMIT 1`).bind(first).first<{ page: number }>())!.page, target).toBeGreaterThan(4);
    expect(await db.prepare("SELECT 1 AS sealed FROM session_pages WHERE owner=? AND sealed=1 LIMIT 1").bind(first).first(), target).not.toBeNull();
    const detail = await get<DocumentTurnDetail>('/turns/' + first);
    expect(detail.toolCounts.total, target).toBe(161);
    expect(detail.toolCounts.shown, target).toBeLessThan(161);
    expect(detail.tools, target).toMatchObject({ total: 161, failed: 1, complete: false, files: ['edited.ts'], filesNamed: 3 });
    expect(detail.responses.map(reply => reply.text), target).toEqual(['closing reply past the head pages']);
    for (const filter of ['failed', 'myco', 'hypha', 'routr', `routr&turn=${first}`]) expect((await get<{ rows: CatalogTurnRow[] }>('/turns?filter=' + filter)).rows.map(r => r.promptId), target).toEqual([first]);
    expect((await get<{ rows: CatalogTurnRow[] }>(`/turns?filter=routr&turn=${(await list()).rows[1]!.promptId}`)).rows, target).toEqual([]);
    const middle = (await list()).rows.find(row => row.preview === 'middle')!;
    for (const [order, starts, ends] of [['asc', 'wide', 'last'], ['desc', 'last', 'wide']]) {
      const query = '/turns?limit=2&order=' + order;
      const page = await get<{ rows: CatalogTurnRow[]; cursor: string }>(query + (order === 'desc' ? '&around=' + middle.promptId : ''));
      const rest = await get<{ rows: CatalogTurnRow[] }>(query + '&cursor=' + encodeURIComponent(page.cursor));
      expect([page.rows.map(row => row.preview), rest.rows.map(row => row.preview)], target).toEqual([[starts, 'middle'], [ends]]);
    }
    const prompts = ['one', 'two', 'three'];
    for (const [agent, digit] of [['cursor', '0'], ['codex', '1']] as const) {
      const session = `undated-${agent}`;
      const records = prompts.map(prompt => agent === 'codex' ? user(prompt) : JSON.stringify({
        role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${prompt}\n</user_query>` }] },
      }) + '\n').join('');
      const undated = await captureDocumentTranscript(db, blobs, session, 'tx_' + digit.repeat(32), records, now, 0, agent);
      await publishDocuments(undated, now + 1_800_002, limits());
      const query = '/turns?limit=2&order=asc';
      const page = await get<{ rows: CatalogTurnRow[]; cursor: string }>(query, session);
      const rest = await get<{ rows: CatalogTurnRow[] }>(query + '&cursor=' + encodeURIComponent(page.cursor), session);
      expect([...page.rows, ...rest.rows].map(row => [row.preview, row.createdAt]), `${target} ${agent}`).toEqual(prompts.map(prompt => [prompt, now]));
    }
    const oldCursor = await worker.fetch(await asOwner(db, base + '/turns?cursor=0:' + first), bindings);
    expect(oldCursor.status, target).toBe(400);
    expect(await oldCursor.json(), target).toMatchObject({ reason: expect.stringContaining('Request the first page again') });
    expect((await singleTurnMaterial(env, 'project', 'long')).text.split('\n').at(-1), target).toBe('[Person] last');
    const edited = await get<{ files: unknown[]; shellEditsUnseen: boolean }>('/files?kind=edited');
    expect(edited, target).toMatchObject({ files: [{ path: 'edited.ts', calls: 1, edits: 1, lastTurn: first }], shellEditsUnseen: true });
    expect(await get('/files?kind=read'), target).toMatchObject({ files: [{ path: 'late-read.ts', calls: 1, edits: 0, lastTurn: first }, { path: 'read.ts', calls: 1, edits: 0, lastTurn: first }] });
    expect(await get(''), target).toMatchObject({ filesEdited: 1, observedFilesEdited: 1, fileEdits: { state: 'unknown', observed: 1 }, counts: { failedTools: 1, userPrompts: 3, mycoCalls: 2, toolsUsed: { hypha: 2, routr: 9, myco: 3 } } });
    expect(await get('/family'), target).toMatchObject({ startedBy: null, continues: null, chain: [], children: [], cursor: null });
    const card = { ...NONE_CARD('mechanical'), done: 'Ran the build.\nOutcome: quoted inside Done', files: ['src/a, b.ts'], outcome: 'Completed the change', decisions: [{ decision: 'ship', reason: 'ready' }] };
    const current = await db.prepare(`SELECT changes FROM turn_cards WHERE turn_key=?`).bind(first).first<{ changes: number }>();
    await commit(db, cardWriteStatement('project', 'long', { turnKey: first, changes: current!.changes }, {
      value: card, signal: 'high', reason: 'model', sharedWith: null, covered: true, runId: null, model: null,
    }, now), sessionProgressStatement('project', 'long', now));
    expect((await get<{ rows: CatalogTurnRow[] }>('/turns?filter=key')).rows[0], target).toMatchObject({ headline: 'Completed the change', signal: 'high', marks: { decisions: true, errors: false } });
    expect((await get<DocumentTurnDetail>('/turns/' + first)).card, target).toBe(encodeCard(card));
    expect(await db.prepare('SELECT card,fields FROM turn_cards WHERE project_id=? AND session_id=? AND turn_key=?').bind('project', 'long', first).first(), target).toEqual({ card: renderCard(card), fields: encodeCard(card) });
    // A session that only read a file lists, under edits, the files its turn summaries name.
    const quietEnv = await captureDocumentTranscript(db, blobs, 'quiet', 'tx_' + 'b'.repeat(32), user('look') + line('response_item', { type: 'function_call', call_id: 'q', name: 'Read', arguments: JSON.stringify({ path: 'seen.ts' }) }) + output('q'), now, 0, 'codex');
    await publishDocuments(quietEnv, now + 1_800_002, limits());
    const quietTurn = (await db.prepare(`SELECT turn_key, changes FROM turn_cards WHERE session_id='quiet'`).first<{ turn_key: string; changes: number }>())!;
    await commit(db, cardWriteStatement('project', 'quiet', { turnKey: quietTurn.turn_key, changes: quietTurn.changes }, { value: { ...card, files: ['src/named.ts'] }, signal: 'high', reason: 'model', sharedWith: null, covered: true, runId: null, model: null }, now));
    const quiet = await worker.fetch(await asOwner(db, '/api/projects/project/sessions/quiet/files?kind=edited'), bindings);
    expect(await quiet.json(), target).toMatchObject({ files: [], namedInSummaries: ['src/named.ts'], summaryTurnsRead: null, namedCut: false });
    const next = await get<{ files: unknown[]; nextCursor: string }>('/files?kind=all&limit=1');
    expect((await get<{ files: { path: string }[] }>('/files?kind=all&limit=1&cursor=' + encodeURIComponent(next.nextCursor))).files.map(row => row.path), target).toEqual(['late-read.ts']);
    const pending = (await db.prepare(`SELECT tool_call_id FROM myco_tool_calls WHERE project_id='project' AND session_id='long' AND success=0 LIMIT 1`)
      .first<{ tool_call_id: string }>())!.tool_call_id;
    expect((await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: token!.id, bodyBytes: 1, now },
      envelope({ eventId: uuid(903), sessionId: 'long', kind: 'tool.use', createdAt: now + 2,
        payload: { toolCallId: pending, promptId: first, toolName: 'mcp__myco__myco_spores', input: { op: 'save' }, success: true } }), env)).persisted, target).toBe(true);
    await publishDocuments(env, now + 1_800_002, limits());
    expect((await list()).rows[0], target).toMatchObject({ toolCallCount: 161, failedTools: 1, mycoCalls: 2,
      toolRollup: { myco: [{ name: 'myco_spores:save', count: 2, failed: 0 }] } });
    const rollup = (await list()).rows[0]!.toolRollup;
    await db.prepare('UPDATE turn_cards SET headline=NULL,marks=NULL WHERE project_id=? AND session_id=? AND turn_key=?').bind('project', 'long', first).run();
    await db.prepare(`DELETE FROM session_edit_paths WHERE session_id='long'`).run();
    await db.prepare(`UPDATE session_prompts SET tool_state=NULL,tool_rollup=NULL,rollup_build=NULL,failed_tools=0,myco_calls=0 WHERE session_id='long'`).run();
    await db.prepare(`UPDATE session_documents SET rollup_after=-1,rollup_page=0,myco_build=0,myco_calls=0,failed_tools=0 WHERE session_id='long'`).run();
    expect((await get<{ rows: CatalogTurnRow[] }>('/turns?filter=hypha')).rows, target).toEqual([]);
    expect(await get(''), target).toMatchObject({ toolEvidenceReady: false, visibility: { nestedToolCalls: 'not_visible' } });
    for (let pass = 0; pass < 10; pass += 1) if (!(await locatePrompts(env, limits())).more) break;
    expect((await list()).rows[0], target).toMatchObject({ toolRollup: rollup, toolsUsed: wide.toolsUsed, failedTools: 1, mycoCalls: 2, headline: 'Completed the change' });
    expect((await get<{ rows: CatalogTurnRow[] }>('/turns?filter=hypha')).rows.map(r => r.promptId), target).toEqual([first]);
    expect(await get(''), target).toMatchObject({ counts: { mycoCalls: 2, failedTools: 1 } });
    for (const path of ['/turns?filter=no%20tool', '/files?kind=bad', '/family?cursor=bad', '/family?limit=many']) {
      expect((await worker.fetch(await asOwner(db, base + path), bindings)).status, target).toBe(400);
    }
    for (const [index, success] of [false, true].entries()) {
      const send = (suffix: number, promptId: string | undefined, ok: boolean) => ingestEvent(db,
        { projectId: 'project', machineId: 'machine', tokenId: token!.id, bodyBytes: 1, now },
        envelope({ eventId: uuid(8400 + index * 10 + suffix), sessionId: 'long', kind: ok ? 'tool.use' : 'tool.failure', createdAt: now + suffix,
          payload: { toolCallId: uuid(8500 + index), ...(promptId === undefined ? {} : { promptId }), toolName: 'exec_command', input: { command: 'routr status' }, success: ok, ...(!ok ? { errorMessage: 'owner failure' } : {}) } }), env);
      expect((await send(1, undefined, success)).persisted, target).toBe(true);
      await publishDocuments(env, now + 1_800_010, limits());
      expect(await get(''), target).toMatchObject({ unplacedToolCalls: 1 + index, counts: { toolsUsed: { hypha: 2, routr: 10 + index, myco: 3 } } });
      expect((await send(2, first, !success)).persisted, target).toBe(true);
      await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: token!.id, bodyBytes: 1, now },
        envelope({ eventId: uuid(8550 + index), sessionId: 'long', kind: 'tool.use', createdAt: now + 3,
          payload: { toolCallId: uuid(8560 + index), promptId: first, toolName: 'Read', input: {}, success: true } }), env);
      await publishDocuments(env, now + 1_800_020, limits());
      expect((await list()).rows[0], target).toMatchObject({ toolCallCount: 162 + index, failedTools: 1, mycoCalls: 2 });
    }
    // A call stored without what it did learns it when it is read again.
    await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: token!.id, bodyBytes: 1, now },
      envelope({ eventId: uuid(8570), sessionId: 'long', kind: 'tool.use', createdAt: now + 3,
        payload: { toolCallId: uuid(8560), promptId: first, toolName: 'exec_command', input: { command: 'routr launch' }, success: true } }), env);
    await publishDocuments(env, now + 1_800_025, limits());
    expect((await list()).rows[0], target).toMatchObject({ toolCallCount: 163, toolsUsed: { routr: 10 } });
    expect(await get(''), target).toMatchObject({ counts: { toolsUsed: { routr: 12 } } });
    await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: token!.id, bodyBytes: 1, now },
      envelope({ eventId: uuid(8600), sessionId: 'long', kind: 'tool.failure', createdAt: now + 4,
        payload: { toolCallId: uuid(8601), promptId: first, toolName: 'unknown', input: { path: 'rename-a.ts' }, success: false, errorMessage: 'unknown call' } }), env);
    await publishDocuments(env, now + 1_800_030, limits());
    await db.prepare(`INSERT INTO session_paths(project_id,session_id,generation,path,tool_calls,last_at)
      SELECT 'project','long',1,value,1,1 FROM json_each(?)`).bind(JSON.stringify(Array.from({ length: 496 }, (_, i) => `path-${i}`))).run();
    expect(await get('/files'), target).toMatchObject({ capped: false });
    await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: token!.id, bodyBytes: 1, now },
      envelope({ eventId: uuid(8602), sessionId: 'long', kind: 'tool.use', createdAt: now + 5,
        payload: { toolCallId: uuid(8601), promptId: first, toolName: 'Read', input: { path: 'rename-b.ts' }, success: true } }), env);
    await publishDocuments(env, now + 1_800_040, limits());
    expect(await get('/files'), target).toMatchObject({ capped: false });
    expect((await db.prepare("SELECT path FROM session_paths WHERE session_id='long' AND path IN ('rename-a.ts','rename-b.ts') LIMIT 2")
      .all<{ path: string }>()).results, target).toEqual([{ path: 'rename-b.ts' }]);
    await db.prepare("INSERT INTO session_paths(project_id,session_id,generation,path,tool_calls,last_at) VALUES('project','long',1,'dropped.ts',1,1)").run();
    expect(await get('/files'), target).toMatchObject({ capped: true });
    expect((await db.prepare(`SELECT COUNT(*) n FROM session_paths WHERE session_id='long'`).first<{ n: number }>())!.n, target).toBe(500);
    let overflow = user('overflow');
    for (let i = 0; i < 501; i += 1) overflow += line('response_item', { type: 'custom_tool_call', call_id: `f${i}`, name: 'apply_patch',
      input: `*** Begin Patch\n*** Add File: overflow-${i}.ts\n+ok\n*** End Patch` }) + output(`f${i}`);
    await captureDocumentTranscript(db, blobs, 'long', 'tx_' + 'd'.repeat(32), overflow, now + 3, 0, 'codex');
    for (let pass = 0; pass < 10; pass += 1) if (!(await publishDocuments(env, now + 1_800_003, limits())).more) break;
    expect(await get(''), target).toMatchObject({ filesEdited: 502, observedFilesEdited: 502, fileEdits: { state: 'unknown', observed: 502 } });
  });
});

test('catch-up backs off broken documents and progresses past an active document', async () => {
  await withDocumentStores(async (db, target) => {
    const blobs = memoryBlobStore(), now = Date.now() - 3_600_000;
    const wide = (tag: string) => user(tag) + Array.from({ length: 160 }, (_, i) =>
      line('response_item', { type: 'function_call', call_id: tag + i, name: 'Read',
        arguments: JSON.stringify({ path: tag + '.ts', padding: 'q'.repeat(60_000) }) }) + output(tag + i)).join('');
    const env = await captureDocumentTranscript(db, blobs, 'a-active', 'tx_' + 'e'.repeat(32), wide('a'), now, 0, 'codex');
    await captureDocumentTranscript(db, blobs, 'z-idle', 'tx_' + 'f'.repeat(32), wide('z'), now, 0, 'codex');
    await captureDocumentTranscript(db, blobs, 'b-broken', 'tx_' + '9'.repeat(32), user('broken') +
      line('response_item', { type: 'function_call', call_id: 'broken', name: 'apply_patch',
        arguments: JSON.stringify({ input: '*** Begin Patch\n*** Add File: broken.ts\n+' + 'x'.repeat(300_000) + '\n*** End Patch' }) }) + output('broken'), now, 0, 'codex');
    for (let pass = 0; pass < 30; pass += 1) if (!(await publishDocuments(env, now + 1_800_000, limits())).more) break;
    const chunk = (await db.prepare(`SELECT c.*,${blobObjectKeySql('c.project_id','c.blob_key',"(SELECT generation FROM blobs WHERE project_id=c.project_id AND key=c.blob_key)")} object_key
      FROM session_chunks c WHERE session_id='b-broken' AND kind='page' ORDER BY chunk_no LIMIT 1`).first<ChunkRow>())!;
    const decoded = await readPageChunk(env, chunk);
    for (const page of decoded.pages) for (const record of page.records) if (record.k === 'tool') { delete record.harness; delete record.files_affected; }
    const bytes = new Uint8Array(await encodePageChunk(decoded)), key = await sha256HexOf(bytes);
    const token = (await db.prepare("SELECT created_by_token_id id FROM sessions WHERE session_id='a-active'").first<{ id: string }>())!.id;
    await prepareDerivedStream(env, { projectId: 'project', sessionId: 'b-broken', tokenId: token, sourceKind: 'document',
      eventId: 'broken-page', resourceId: 'broken-page', envelopeHash: 'broken-page' },
      { size: bytes.length, digest: key, stream: () => new Blob([bytes]).stream() }, now, { sql: '1', params: [] });
    await db.prepare("UPDATE session_chunks SET blob_key=?,bytes=?,source_id='broken-page' WHERE session_id='b-broken' AND chunk_no=?").bind(key, bytes.length, chunk.chunk_no).run();
    const missing = (await db.prepare("SELECT blob_key FROM session_chunks WHERE session_id='b-broken' AND kind='body' LIMIT 1").first<{ blob_key: string }>())!.blob_key;
    for (const key of blobs.objects.keys()) if (key.includes(missing)) blobs.objects.delete(key);
    await db.prepare('UPDATE session_prompts SET tool_state=NULL,tool_rollup=NULL,rollup_build=NULL').run();
    await db.prepare('UPDATE session_documents SET rollup_after=-1,rollup_page=0,rollup_record=0,myco_build=0,paths_build=NULL').run();
    await db.prepare("UPDATE turn_cards SET state='pending',settle_at=0,due_at=NULL WHERE session_id='z-idle'").run();
    const prompt = (await db.prepare("SELECT prompt_id FROM session_prompts WHERE session_id='a-active' LIMIT 1").first<{ prompt_id: string }>())!.prompt_id;
    for (let cycle = 0; cycle < 12; cycle += 1) {
      await locatePrompts(env, limits());
      await ingestEvent(db, { projectId: 'project', machineId: 'machine', tokenId: token, bodyBytes: 1, now },
        envelope({ eventId: uuid(8200 + cycle), sessionId: 'a-active', kind: 'tool.use', createdAt: now + cycle,
          payload: { toolCallId: uuid(8300 + cycle), promptId: prompt, toolName: 'Bash', input: {}, success: true } }), env);
      await publishDocuments(env, now + 1_900_000 + cycle * 60_000, limits());
      if (cycle === 0) expect(await db.prepare("SELECT rollup_after FROM session_documents WHERE session_id='z-idle'").first(), target)
        .not.toEqual({ rollup_after: -1 });
    }
    expect(await db.prepare("SELECT rollup_after FROM session_documents WHERE session_id='z-idle'").first(), target).toEqual({ rollup_after: null });
    expect(await db.prepare("SELECT rollup_after FROM session_documents WHERE session_id='a-active'").first(), target).toEqual({ rollup_after: null });
    const broken = (await db.prepare("SELECT rollup_due,rollup_failure FROM session_documents WHERE session_id='b-broken'").first<{ rollup_due: number; rollup_failure: string }>())!;
    expect(broken.rollup_failure, target).toBe('document_object_missing');
    expect(broken.rollup_due, target).toBeGreaterThan(Date.now());
    expect(await db.prepare("SELECT 1 settled FROM turn_cards WHERE session_id='z-idle' AND settle_at IS NULL LIMIT 1").first(), target).not.toBeNull();
    const pageKey = (await db.prepare(`SELECT ${blobObjectKeySql('c.project_id','c.blob_key',"(SELECT generation FROM blobs WHERE project_id=c.project_id AND key=c.blob_key)")} key
      FROM session_chunks c WHERE session_id='b-broken' AND kind='page' ORDER BY chunk_no LIMIT 1`).first<{ key: string }>())!.key;
    blobs.objects.delete(pageKey);
    await db.prepare("UPDATE turn_cards SET state='pending',settle_at=0 WHERE session_id='b-broken'").run();
    await publishDocuments(env, now + 3_000_000, limits());
    expect((await db.prepare("SELECT settle_at FROM turn_cards WHERE session_id='b-broken' LIMIT 1").first<{ settle_at: number }>())!.settle_at, target)
      .toBeGreaterThan(now + 3_000_000);
  });
});
