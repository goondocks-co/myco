import { publishFixtureDocuments, readFixtureRecords } from '../myco-server/helpers/fixtures.js';
/**
 * The gate #1147 opened and #1155 closes: one transcript, one writer.
 *
 * Under #1147 two arms wrote the same rows — the member's own derivation over
 * the transcript and the Deployment's parse of the same bytes — and this file
 * held them equal. Under #1155 the member derives nothing from a transcript the
 * Deployment parses: the retained hooks ship the bytes, and the parse is the
 * only writer. What this file holds now is that REPLAYING THE RETAINED HOOKS
 * over the A3 parity fixture reproduces the parity rows — the prompts (typed
 * and queued, on their derived ids), the plan under the key the parse derives,
 * the tool call and the reply — and that no second writer exists: every turn
 * row carries the parse's producer, and the member's side of the wire holds
 * only the session, the segments and the end.
 *
 * The hooks are the REAL ones, driven through the same runner a harness
 * invokes, against the in-process worker. A replayed list of envelopes would
 * prove the parse reads a transcription of the member rather than the member.
 * Cross-package imports belong in `tests/meta/`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KINDS } from '@myco-server-worker/ingest/kinds.js';
import { TRANSCRIPT_PARSE_ADAPTER, SERVER_PROTOCOL, SESSION_END_SETTLE_MS } from '@myco-server-worker/constants.js';
const TRANSCRIPT_PRODUCER={adapter:TRANSCRIPT_PARSE_ADAPTER,version:String(SERVER_PROTOCOL)};
import { promptIdFor } from '@myco-server-worker/ingest/parsers/index.js';
import { canonicalRecordId } from '@goondocks/myco-shared/record-identity';
import { uuidv5 } from '@myco-server-worker/hash.js';
import { memberRig, tempMycoHome, type MemberRig } from '../member/helpers/server.js';
import { registerTestMember, recordingFetch, runHook } from '../member/helpers/hooks.js';
import { listTranscripts } from '@myco-server-worker/read/transcript.js';

const SESSION = 's-parity';

/** The A3 parity fixture: a typed prompt, a reply carrying a tagged plan and a tool call, the tool's result, a queued command, a closing reply. */
const transcriptText = [
  { type: 'user', promptId: '11111111-1111-4111-8111-111111111111', message: { content: 'add the retention window' }, uuid: 'u1', timestamp: '2026-09-01T10:00:01Z', sessionId: SESSION },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Working.\n\n<ultraplan>\n# Retention\n- [ ] leaf\n</ultraplan>' }, { type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: '/repo/x.ts' } }] }, uuid: 'a1', timestamp: '2026-09-01T10:00:02Z', sessionId: SESSION },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'ok' }] }, uuid: 'r1', timestamp: '2026-09-01T10:00:03Z', sessionId: SESSION },
  { type: 'attachment', attachment: { type: 'queued_command', prompt: 'and run the tests' }, uuid: '22222222-2222-4222-8222-222222222222', timestamp: '2026-09-01T10:00:04Z', sessionId: SESSION },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Tests pass.' }] }, uuid: 'a2', timestamp: '2026-09-01T10:00:05Z', sessionId: SESSION },
].map((o) => `${JSON.stringify(o)}\n`).join('');

let mycoHome: string;
let rig: MemberRig;
let repo: string;
let spy: ReturnType<typeof recordingFetch>;
const savedHome = process.env.MYCO_HOME;

beforeEach(async () => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  rig = await memberRig();
  repo = path.join(mycoHome, 'repo');
  execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty'], { stdio: 'ignore' });
  registerTestMember({ root: repo, mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
  spy = recordingFetch(rig.fetch);
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
});

/** The transcript on disk, which is what the hooks read. */
function onDisk(text: string, sessionId = SESSION): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-parity-'));
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, text);
  return file;
}

/** The retained hooks over one session: start, the prompt hook for the typed prompt, the turn end, the session end. */
async function replay(file: string, sessionId = SESSION, prompt = 'add the retention window'): Promise<void> {
  const common = { session_id: sessionId, transcript_path: file, cwd: repo };
  await runHook('session-start', { ...common, hook_event_name: 'SessionStart' }, { helpers: 'run', fetch: spy.fetch });
  await runHook('user-prompt-submit', { ...common, hook_event_name: 'UserPromptSubmit', prompt }, { helpers: 'run', fetch: spy.fetch });
  await runHook('stop', { ...common, hook_event_name: 'Stop', last_assistant_message: 'Tests pass.' }, { helpers: 'run', fetch: spy.fetch });
  await runHook('session-end', { ...common, hook_event_name: 'SessionEnd' }, { helpers: 'run', fetch: spy.fetch });
  for (let pass = 0; pass < 20; pass += 1) {
    if ((await publishFixtureDocuments(rig.env.serverEnv, Date.now() + SESSION_END_SETTLE_MS)).changed === 0) break;
  }
}

const rows = async (table: string, columns: string[], order: string): Promise<Record<string, unknown>[]> => {
  const kind = ({prompt_batches:'prompt',responses:'reply',tool_calls:'tool'} as Record<string,string>)[table];
  if(kind === undefined) return rig.env.sqlite.query(`SELECT ${columns.join(', ')} FROM ${table} WHERE project_id='proj_1' ORDER BY ${order}`).all() as Record<string,unknown>[];
  const records=(await readFixtureRecords(rig.env.serverEnv,'proj_1')).filter(record=>record.k===kind);
  const values=records.map(record=>Object.fromEntries(columns.map(column=>[column,column==='prompt_id'&&kind==='prompt'?record.id:column==='success'?Number(record.success):record[column]])));
  return values.sort((a,b)=>String(a[order]).localeCompare(String(b[order])));
};

describe('retained-hook replay reproduces the parity rows', () => {
  it('lands both prompts on the ids the parse derives, with their text and origin', async () => {
    await replay(onDisk(transcriptText));
    expect(await rows('prompt_batches', ['prompt_id', 'text', 'origin', 'prompt_kind'], 'text')).toEqual([
      { prompt_id: await promptIdFor(SESSION, 'user_prompt', '11111111-1111-4111-8111-111111111111'), text: 'add the retention window', origin: 'user', prompt_kind: 'unmarked' },
      { prompt_id: await promptIdFor(SESSION, 'queued_command', '22222222-2222-4222-8222-222222222222'), text: 'and run the tests', origin: 'user', prompt_kind: 'queued_command' },
    ]);
  });

  it('lands the tagged plan under the key the parse derives, with the channel it arrived through', async () => {
    await replay(onDisk(transcriptText));
    expect(await rows('plans', ['plan_key', 'title', 'content', 'status', 'source', 'origin_path'], 'plan_key')).toEqual([
      { plan_key: await canonicalRecordId(uuidv5, { scheme: 'source-record-v1', kind: 'plan', sessionId: SESSION,
        transcriptId: String((await rows('transcripts', ['transcript_id'], 'transcript_id'))[0].transcript_id), agent: 'claude-code',
        source: { key: 'a1', thread: 'main', block: 0 }, offset: Buffer.byteLength(transcriptText.split('\n')[0]) + 1, tag: 'ultraplan', coordinate: [0, 0] }), title: 'Retention', content: '# Retention\n- [ ] leaf', status: 'active', source: 'tag', origin_path: 'transcript:ultraplan' },
    ]);
  });

  it('lands the tool call with its result and the replies, keyed to the prompts that produced them', async () => {
    await replay(onDisk(transcriptText));
    const typed = await promptIdFor(SESSION, 'user_prompt', '11111111-1111-4111-8111-111111111111');
    const queued = await promptIdFor(SESSION, 'queued_command', '22222222-2222-4222-8222-222222222222');
    expect(await rows('tool_calls', ['prompt_id', 'tool_name', 'output_preview', 'success'], 'tool_name')).toEqual([{ prompt_id: typed, tool_name: 'Read', output_preview: 'ok', success: 1 }]);
    expect(await rows('responses', ['prompt_id', 'text'], 'text')).toEqual([
      { prompt_id: queued, text: 'Tests pass.' },
      { prompt_id: typed, text: 'Working.\n\n<ultraplan>\n# Retention\n- [ ] leaf\n</ultraplan>' },
    ]);
  });

  it('has one writer: every turn row carries the parse\'s producer, and the member\'s side holds only the session, the segment and the end', async () => {
    await replay(onDisk(transcriptText));
    const producers = (kind: string) => new Set((rig.env.sqlite.query(`SELECT DISTINCT producer_adapter a FROM events WHERE kind = ?`).all(kind) as { a: string }[]).map((r) => r.a));
    for (const kind of ['prompt', 'tool.use', 'response', 'plan']) expect({ kind, producers: [...producers(kind)] }).toEqual({ kind, producers: [] });
    // A turn's start and end are the member's own records of when the turn ran, not rows of it.
    const member = (rig.env.sqlite.query(`SELECT kind FROM events WHERE producer_adapter <> ? AND kind <> 'turn' ORDER BY received_at, rowid`).all(TRANSCRIPT_PRODUCER.adapter) as { kind: string }[]).map((r) => r.kind);
    expect(member).toEqual(['session.start', 'transcript.segment', 'session.end', 'session.end']);
    expect(await rows('knowledge_git_provenance', ['capture_point'], 'capture_point')).toEqual([
      { capture_point: 'session_end' }, { capture_point: 'session_start' }, { capture_point: 'turn_end' },
    ]);
    expect((await readFixtureRecords(rig.env.serverEnv,'proj_1')).filter(record=>record.k==='prompt')).toHaveLength(2);
    expect((await readFixtureRecords(rig.env.serverEnv,'proj_1')).filter(record=>record.k==='reply')).toHaveLength(2);
  });

  it('covers every kind the member still ships and every kind the parse writes, from the catalogue rather than a list', () => {
    const names = KINDS.map((k) => k.name);
    for (const kind of ['session.start', 'session.end', 'transcript.segment', 'plan', 'tool.use', 'tool.failure']) expect(names).toContain(kind);
    for (const kind of ['prompt', 'response', 'tool.use', 'tool.failure', 'plan']) expect(names).toContain(kind);
  });
});

it('publishes the same Claude Code session across compaction and a writer id change on resume', async () => {
  const first = fs.readFileSync(new URL('../fixtures/claude-resume-before.jsonl', import.meta.url), 'utf8');
  const resumed = fs.readFileSync(new URL('../fixtures/claude-resume-after.jsonl', import.meta.url), 'utf8');
  const file = onDisk(first);
  await replay(file, SESSION, 'Read orchard');
  fs.appendFileSync(file, resumed);
  await replay(file, SESSION, 'Read garden');
  const records = await readFixtureRecords(rig.env.serverEnv, 'proj_1', SESSION);
  const prompts = records.filter(row => row.k === 'prompt' && row.prompt_kind === 'user_prompt');
  expect(prompts.map(row => row.text).sort()).toEqual(['Read garden', 'Read meadow', 'Read orchard']);
  expect(records.filter(row => row.prompt_kind === 'compact_summary').map(row => row.text).sort()).toEqual(['Summary garden', 'Summary meadow', 'Summary orchard']);
  for (const prompt of prompts) {
    expect(records.filter(row => row.k === 'tool' && row.prompt_id === prompt.id).map(row => row.output_preview)).toEqual([String(prompt.text).slice(5)]);
    expect(records.filter(row => row.k === 'reply' && row.prompt_id === prompt.id).map(row => row.text)).toEqual([`Finished ${String(prompt.text).slice(5)}`]);
  }
  expect(await listTranscripts(rig.env.db, { projectId: 'proj_1' }, SESSION, { limit: 1 })).toMatchObject([
    { parsedOffset: fs.statSync(file).size, parseError: null, parseWarning: { branch: 'foreign_session_record', offset: Buffer.byteLength(first) + resumed.indexOf('{"type":"user","uuid":"foreign"') } },
  ]);
  expect(await rows('sessions', ['parent_session_id', 'parent_reason'], 'session_id'))
    .toEqual([{ parent_session_id: null, parent_reason: null }]);
});
