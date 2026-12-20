/**
 * An upload, and capture writes whose admissions are switched on by what the event names (an uploaded blob, a continued row, a referenced
 * prompt, a delivery's prompt scheme) cost D1 the same as the Project's history grows, each with the decision it is served under.
 */
import worker from '@myco-server-worker/index.js';
import { definedStatements } from '@myco-server-worker/db/kernel/statement.js';
import { issueMemberToken } from './helpers/member-token.js';
import { reply, tx, user } from './helpers/document-publication.js';
import { expect, it, setSystemTime } from 'bun:test';
import { HOOK_NAMED_SCHEMES } from '@goondocks/myco-shared/prompt-identity';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { handleBlobUpload } from '@myco-server-worker/api/blobs.js';
import { handleEvents } from '@myco-server-worker/api/events.js';
import { authorizeOperation } from '@myco-server-worker/auth/authorization.js';
import { type IngestResult } from '@myco-server-worker/ingest/events.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { uploadBlob, publishDocuments } from './helpers/capture.js';
import { envelope, memberPost, sqliteEnv, uuid, memoryBlobStore, recordingLimiter } from './helpers/fixtures.js';
import { HELD_SEGMENTS_PAGE } from '@myco-server-worker/db/capture/transcripts.js';
import { parseSegments } from '@myco-server-worker/db/transcripts/parse-segments.js';
import { d1TwoScale, eachUnit, expectTwoScale } from './helpers/two-scale.js';

const PROJECT = 'proj_capture_cost';
const BLOB = await sha256Hex('x');
const CONTEXT = { projectId: PROJECT, machineId: 'machine', tokenId: 'credential', bodyBytes: 100, now: 2_000 };
/** Rows a request may read at the large size beyond the small one: random ids land in different places among a Project's rows. */
const BOUNDED_EXTRA = 10;
/** A transcript with a later piece for every unit. */
const LONG = `tx_${'d'.repeat(32)}`;

it('D1 capture of tool calls, attachments, segments, plans and deliveries costs the same as the Project\'s history grows', async () => {
  const blobs = memoryBlobStore();
  let env: ServerEnv;
  const sessionOf = (scale: number | 'long') => `capture-${scale}`;
  const { projectId, machineId, tokenId, now, bodyBytes } = CONTEXT;
  const decide = async (db: RelationalStore, declaration: typeof handleEvents.declaration | typeof handleBlobUpload.declaration) => {
    const decision = await authorizeOperation(db, declaration, { kind: 'member', memberId: 'member', machineId, tokenId }, { projectId, capture: true }, now);
    if (decision.kind !== 'authorized') throw new Error(decision.code);
    return decision;
  };
  const upload = async (db: RelationalStore, text: string, duplicate: boolean) => {
    const answer = await handleBlobUpload.invoke(await decide(db, handleBlobUpload.declaration), { env, now,
      upload: { key: await sha256Hex(text), mediaType: 'text/plain', contentLength: text.length, body: new Response(text).body } } as never, () => now);
    expect(await answer.json()).toMatchObject({ stored: true, duplicate });
  };
  const event = async (db: RelationalStore, scale: number | 'long', kind: string, payload: Record<string, unknown>, expected: IngestResult) => {
    const body = { eventId: crypto.randomUUID(), sessionId: sessionOf(scale), kind, createdAt: 1_000, channel: 'cli', producer: { adapter: 'claude-code', version: '1' }, payload };
    const answer = await handleEvents.invoke(await decide(db, handleEvents.declaration), { env: { ...env, afterResponse() {} }, now, form: 'object', body, delivery: { bodyBytes, turnEnd: false } } as never, () => now);
    expect(await answer.json()).toEqual(expected);
  };
  const projected = { persisted: true, projected: true } as const;
  const costs = await d1TwoScale({
    sizes: [1_000, 5_000],
    setup: async (db) => {
      await db.prepare('INSERT INTO projects(project_id,name,created_at) VALUES(?, ?, 1)').bind(PROJECT, PROJECT).run();
      await db.prepare("INSERT INTO members(id,label,created_at) VALUES('member','member',1)").run();
      await db.prepare("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES('machine','member',1)").run();
      await db.prepare(`INSERT INTO member_credentials(purpose,id,member_id,machine_id,token_hash,issued_at,expires_at,lineage_root,lineage_started_at)
        VALUES('person','credential','member','machine','hash',1,${Date.now() + 10_000_000},'credential',1)`).run();
      await db.prepare("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES(?,'capture-long','machine','credential',1,1)").bind(PROJECT).run();
      await db.prepare("INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,size,segment_count,first_received_at,last_received_at,token_id) VALUES(?,?,'capture-long','machine',5000,5000,1,1,'credential')").bind(PROJECT, LONG).run();
      env = serverEnvFromBindings({ MYCO_DB: db, BUCKET: blobs, SOURCE_LIMIT: recordingLimiter(), TOKEN_LIMIT: recordingLimiter() });
      await uploadBlob({ db, blobs }, { ...CONTEXT, now: 1 }, 'x');
    },
    grow: async (db, from, to) => {
      await eachUnit(db, from, to, `INSERT INTO transcript_segments(project_id,transcript_id,base_offset,length,blob_key,event_id,created_at,received_at,token_id)
        SELECT ?3,'${LONG}',i,1,'${BLOB}',printf('long-%06d',i),1,1,'credential' FROM n`, PROJECT);
      await eachUnit(db, from, to, `INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
        SELECT ?3,printf('seed-%06d',i),'machine','credential',1,1 FROM n`, PROJECT);
      await eachUnit(db, from, to, `INSERT INTO session_prompts(project_id,prompt_id,session_id,generation,turn_key,created_at,ord,origin)
        SELECT ?3,printf('prompt-%06d',i),printf('seed-%06d',i),1,printf('prompt-%06d',i),i,i,'user' FROM n`, PROJECT);
      await eachUnit(db, from, to, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at,raw_revision)
        SELECT ?3,printf('seed-event-%06d',i),printf('seed-%06d',i),'credential','tool.use','cli',json_object('toolCallId',printf('tool-%06d',i)),'hash',1,1,1 FROM n`, PROJECT);
      await eachUnit(db, from, to, `INSERT INTO blobs(project_id,key,size,media_type,token_id,received_at,generation)
        SELECT ?3,printf('%064d',i),1,'text/plain','credential',1,'00000000-0000-4000-8000-000000000001' FROM n`, PROJECT);
      await eachUnit(db, from, to, `INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,size,first_received_at,last_received_at,token_id)
        SELECT ?3,printf('tx_%032d',i),printf('seed-%06d',i),'machine',1,1,1,'credential' FROM n`, PROJECT);
      await eachUnit(db, from, to, `INSERT INTO attachments(project_id,attachment_id,session_id,event_id,blob_key,media_type,byte_size,created_at,token_id,received_at)
        SELECT ?3,printf('attachment-%06d',i),printf('seed-%06d',i),printf('seed-event-%06d',i),printf('%064d',i),'text/plain',1,1,'credential',1 FROM n`, PROJECT);
      await eachUnit(db, from, to, `INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,content,content_hash,status,created_at,updated_at,token_id,received_at)
        SELECT ?3,printf('plan-%06d',i),printf('seed-%06d',i),printf('seed-event-%06d',i),'machine','body','hash','active',1,1,'credential',1 FROM n`, PROJECT);
    },
    cases: [
      { name: 'upload of new bytes', extra: BOUNDED_EXTRA, run: (db) => upload(db, crypto.randomUUID(), false) },
      { name: 'upload of bytes its member already uploaded', extra: BOUNDED_EXTRA, run: (db) => upload(db, 'x', true) },
      { name: 'session.start', run: (db, { scale }) => event(db, scale, 'session.start', { agent: 'claude-code' }, projected) },
      { name: 'tool call naming its prompt, input in an uploaded blob', extra: BOUNDED_EXTRA, run: (db, { scale }) =>
        event(db, scale, 'tool.use', { toolCallId: crypto.randomUUID(), promptId: crypto.randomUUID(), toolName: 'Read', blob: BLOB, success: true }, projected) },
      { name: 'attachment of an uploaded blob', extra: BOUNDED_EXTRA, run: (db, { scale }) =>
        event(db, scale, 'attachment', { attachmentId: crypto.randomUUID(), blob: BLOB }, projected) },
      { name: 'transcript segment', extra: BOUNDED_EXTRA, run: (db, { scale }) =>
        event(db, scale, 'transcript.segment', { transcriptId: `tx_${'abc'[scale + 1]!.repeat(32)}`, baseOffset: 0, length: 1, blob: BLOB, agent: 'claude-code' },
          { ...projected, transcript: { size: 1, segmentCount: 1 } }) },
      { name: 'a piece of a long transcript sent again', extra: BOUNDED_EXTRA, run: (db) => event(db, 'long', 'transcript.segment',
        { transcriptId: LONG, baseOffset: 0, length: 1, blob: BLOB, agent: 'claude-code' }, { persisted: true, duplicate: true, transcript: { size: 5_000, segmentCount: 5_000 } } as never) },
      { name: 'one pass of the parser over a long transcript', extra: BOUNDED_EXTRA, run: async (db) =>
        expect((await parseSegments(db, PROJECT, LONG, 0, 8)).map((segment) => segment.base_offset)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]) },
      { name: 'plan with its body in an uploaded blob', extra: BOUNDED_EXTRA, run: (db, { scale }) =>
        event(db, scale, 'plan', { planKey: crypto.randomUUID(), blob: BLOB, title: 'Plan' }, projected) },
      { name: 'delivery naming its prompt under a scheme', extra: BOUNDED_EXTRA, run: (db, { scale }) =>
        event(db, scale, 'context.delivered', { receiptId: crypto.randomUUID(), answerId: crypto.randomUUID(), renderedIn: crypto.randomUUID(),
          renderedScheme: HOOK_NAMED_SCHEMES[0] }, { persisted: true }) },
    ],
    warm: true,
  });
  expectTwoScale(costs);
  // The later pieces prove bytes that differ; the same piece needs none of them.
  expect(costs.find(({ name }) => name === 'a piece of a long transcript sent again')!.reads[0]).toBeLessThan(HELD_SEGMENTS_PAGE);
}, 180_000);

it('bounds compiled work for the complete member commits of a second prompt without a start and a later live segment', async () => {
  const now = 1_800_000_000_000;
  const f = sqliteEnv();
  const { db, sqlite, executed } = f;
  setSystemTime(new Date(now));
  try {
    const { token, tokenId } = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    console.log(sqlite.query(`SELECT sqlite_version() AS sqlite, value AS schema, (SELECT foreign_keys FROM pragma_foreign_keys) AS foreign_keys,
      EXISTS(SELECT 1 FROM sqlite_master WHERE name='sqlite_stat1') AS analyzed FROM schema_meta WHERE key='version'`).get());
    const names = new Map([...definedStatements()].map(([name, text]) => [text, name]));
    const measure = (kind: string, sql: string[], ceiling?: number) => {
      let total = 0, largest = 0, detail = '';
      for (const text of sql) {
        const statement = sqlite.prepare(`EXPLAIN ${text}`);
        try {
          const program = statement.all() as { addr: number; p4: string | null }[];
          total += program.length;
          if (program.length <= largest) continue;
          largest = program.length;
          const starts = program.flatMap(({ addr, p4 }, i) => addr === 0 && p4?.startsWith('-- TRIGGER ') ? [{ i, p4 }] : []);
          const trigger = starts.map(({ i, p4 }, n) => ({ name: p4, size: (starts[n + 1]?.i ?? largest) - i })).sort((a, b) => b.size - a.size)[0];
          detail = `${names.get(text) ?? text.slice(0, 80)} (${largest}), ${trigger?.name ?? 'no trigger'} (${trigger?.size ?? 0})`;
        } finally { statement.finalize(); }
      }
      const report = `${kind} compiled ${total} instructions, largest ${detail}`;
      console.log(report);
      if (ceiling !== undefined) expect(total, report).toBeLessThanOrEqual(ceiling);
    };
    const send = async (id: number, kind: string, payload: unknown, ceiling?: number) => {
      const eventId = uuid(id);
      const held = () => sqlite.query('SELECT 1 FROM events WHERE event_id=?').get(eventId);
      let batch: string[] | undefined;
      f.env.MYCO_DB = { ...db, batch: async (...args: Parameters<typeof db.batch>) => {
        const from = executed.length;
        const result = await db.batch(...args);
        if (!batch && held()) batch = executed.slice(from);
        return result;
      } };
      const res = await worker.fetch(memberPost(token, envelope({ eventId, kind, payload, createdAt: now })), f.env);
      expect(await res.json()).toMatchObject({ persisted: true, projected: true });
      expect(held()).toBeTruthy();
      if (!batch?.length) throw new Error(`No observed commit for ${kind}`);
      if (ceiling !== undefined) measure(kind, batch, ceiling);
    };
    const segment = async (id: number, text: string, baseOffset: number, ceiling?: number) => {
      const blob = await uploadBlob(f.serverEnv, { projectId: 'proj_1', tokenId, now }, text);
      await send(id, 'transcript.segment', { transcriptId: tx, agent: 'codex', blob, length: text.length, baseOffset,
        ...(baseOffset ? { headHash: 'a'.repeat(64) } : {}) }, ceiling);
    };
    await send(10, 'prompt', { promptId: uuid(70), origin: 'user', text: 'first' });
    await send(11, 'prompt', envelope().payload, 30_000);
    const first = user(uuid(2), 'hi');
    await segment(12, first, 0);
    await segment(13, reply('done'), first.length, 23_000);
    expect(sqlite.query('SELECT head_hash FROM transcripts').get()).toEqual({ head_hash: 'a'.repeat(64) });
    executed.length = 0;
    const published = await publishDocuments(f.serverEnv, now, { calls: 500, deadline: now + 60_000, clock: () => now });
    expect(published.changed).toBeGreaterThan(0);
    measure('publisher', executed);
  } finally { setSystemTime(); sqlite.close(); }
});
