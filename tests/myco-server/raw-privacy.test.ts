import { readFixtureRecords } from './helpers/fixtures.js';
import { publishFixtureDocuments } from './helpers/fixtures.js';
import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import worker from '@myco-server-worker/index.js';
import { createBackup, backupArtifact } from '@myco-server-worker/core/backup.js';
import { RawResourceReader } from '@myco-server-worker/core/raw-resources.js';
import { issueMemberToken } from './helpers/member-token.js';
import { MASKED_SERVER_VALUE, SERVER_VALUE } from '../helpers/secret-corpus.js';
import { assertRawPrivacy } from '../parity/scenarios/raw-privacy.js';
import type { ParityTarget } from '../parity/harness.js';
import { envelope, memberHeaders, memberPost, registeredObject, sqliteEnv } from './helpers/fixtures.js';
import { asOwner, asOwnerPost, asOwnerPut, OWNER_ENV, ownerCookie, SESSION_SECRET } from './helpers/owner.js';
import { deploymentIdentity } from '@myco-server-worker/auth/authorization.js';

describe('raw capture privacy regression gate', () => {
  it('holds publication and provider calls until an unreadable key is replaced', async () => {
    const e = sqliteEnv();
    try {
      const token = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
      const prompt = envelope({ payload: { promptId: randomUUID(), text: SERVER_VALUE, origin: 'user' } });
      expect(await (await worker.fetch(memberPost(token.token, prompt), e.env)).json()).toMatchObject({ persisted: true });
      const named = envelope({ eventId: randomUUID(), kind: 'subagent.start', payload: { subagentId: randomUUID(), agentType: SERVER_VALUE } });
      expect(await (await worker.fetch(memberPost(token.token, named), e.env)).json()).toMatchObject({ persisted: true });
      e.sqlite.run(`INSERT INTO session_injections (project_id, session_id, kind, created_at) VALUES ('proj_1', 'sess_1', ?, 5), ('proj_1', 'sess_1', ?, 5)`,
        [`cortex:a ${SERVER_VALUE}`, `cortex:b ${SERVER_VALUE}`]);
      let key = btoa('a'.repeat(32));
      Object.assign(e.env, OWNER_ENV, { SECRET_WRAP_KEY: { get: async () => key }, AI: {}, VECTORIZE: {} });
      const save = async () => worker.fetch(await asOwnerPut(e.db, '/api/secrets/openai', { value: SERVER_VALUE }), e.env);
      const read = async (path: string) => (await worker.fetch(await asOwner(e.db, '/api/' + path), e.env)).json();
      expect((await save()).status).toBe(200);
      const sender = await (await worker.fetch(await asOwnerPost(e.db, '/api/telemetry/keys', { label: 'sender' }), e.env)).json() as { key: string };
      const block = { sessionId: 'sess_1', kind: 'subagent', agentType: `c ${SERVER_VALUE}` };
      expect(await (await worker.fetch(memberPost(token.token, block, '/context/session'), e.env)).json()).toMatchObject({ persisted: true });
      expect(e.sqlite.query("SELECT agent_label FROM session_injections WHERE agent_label IS NOT NULL").all()).toEqual([{ agent_label: `c ${MASKED_SERVER_VALUE}` }]);
      // A name stored before it was masked is masked when read, and no page, key or cursor carries it.
      for (const [child, field] of [['context-injections', 'kind'], ['unplaced', 'id']] as const) {
        const shown: string[] = [];
        for (let cursor: string | null = ''; cursor !== null;) {
          const page = await read(`projects/proj_1/sessions/sess_1/${child}?limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`) as { rows: Record<string, string>[]; cursor: string | null };
          expect(JSON.stringify(page)).not.toContain(SERVER_VALUE);
          shown.push(...page.rows.map(row => row[field]!));
          cursor = page.cursor;
        }
        expect(shown.filter(kind => kind.startsWith('cortex:')).sort()).toEqual(['a', 'b', 'c'].map(name => `cortex:${name} ${MASKED_SERVER_VALUE}`));
      }
      key = btoa('b'.repeat(32));
      const now = Date.now();
      expect(await publishFixtureDocuments(e.serverEnv, now)).toEqual({ held: 'unreadable_secrets', changed: 0, more: false });
      expect(await readFixtureRecords(e.serverEnv, 'proj_1')).toEqual([]);
      const finding = expect.objectContaining({ kind: 'unreadable_secrets', slots: ['openai'], paused: expect.stringMatching(/^Capture, .*saves, prompt memory, run reports/), action: expect.stringContaining('Settings › Provider keys') });
      expect(await read('status')).toMatchObject({ findings: expect.arrayContaining([finding]) });
      expect(await read('attention')).toMatchObject({ items: expect.arrayContaining([finding]) });
      expect(await read('projects/proj_1/search?q=cobalt&mode=semantic')).toMatchObject({ mode: 'fts', provider_unavailable: true });
      expect(await e.serverEnv.completionProvider?.()).toMatchObject({ held: { reason: 'unreadable' } });
      // The family still opens; a label that cannot be masked is withheld.
      expect(await read('projects/proj_1/sessions/sess_1/family')).toMatchObject({ threads: { rows: [{ source: 'hook', label: null }] } });
      const withheld = await read('projects/proj_1/sessions/sess_1/context-injections') as { rows: { key: string; kind: string }[] };
      expect(withheld.rows.map(row => row.kind)).toEqual(['cortex:', 'cortex:', 'cortex:']);
      expect(new Set(withheld.rows.map(row => row.key)).size).toBe(3);
      const saved = await worker.fetch(memberPost(token.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_spores',
        arguments: { project: 'proj_1', op: 'save', type: 'gotcha', content: 'held text', agent_line: 'When a save waits, read why.' } } }, '/mcp'), e.env);
      expect(await saved.json()).toMatchObject({ result: { isError: true, structuredContent: { result: { error: expect.stringMatching(/Capture, .*saves.* are paused.*Settings › Provider keys/s) } } } });
      const exported = await worker.fetch(new Request('https://s/v1/traces', { method: 'POST',
        headers: { authorization: `Bearer ${sender.key}`, 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' }, body: '{}' }), e.env);
      expect([exported.status, exported.headers.get('retry-after')]).toEqual([503, '60']);
      let awake = false;
      e.env.CLOCK = { idFromName: String, get: () => ({ ensure: async () => { awake = true; } }) };
      expect((await save()).status).toBe(200);
      expect(awake).toBe(true);
      await publishFixtureDocuments(e.serverEnv, now);
      expect(await readFixtureRecords(e.serverEnv, 'proj_1')).toContainEqual(expect.objectContaining({ k: 'prompt', text: MASKED_SERVER_VALUE }));
    } finally { e.sqlite.close(); }
  });

  it('keeps bundle body and receipt private while the uploader can read its logical event', async () => {
    const e = sqliteEnv();
    try {
      const token = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
      const captured = envelope({ kind: 'compaction.pre', payload: { summary: 'private source' } });
      expect(await (await worker.fetch(memberPost(token.token, captured), e.env)).json()).toMatchObject({ persisted: true });
      const reader = new RawResourceReader(e.serverEnv, { projectId: 'proj_1' }, { kind: 'member', memberId: 'mem_machine_2' });
      const body = 'a'.repeat(64);
      const receipt = 'b'.repeat(64);
      for (const key of [body, receipt]) {
        e.sqlite.query(`INSERT INTO blobs(project_id,key,size,media_type,token_id,received_at,generation)
          VALUES(?,?,1,'application/json',?,1,?)`).run('proj_1', key, token.tokenId, randomUUID());
        expect(await reader.allows({ kind: 'blob', id: key }, 'read')).toBe(true);
      }
      const hash = e.sqlite.query(`SELECT envelope_hash FROM events WHERE project_id=? AND event_id=?`)
        .get('proj_1', captured.eventId) as { envelope_hash: string };
      e.sqlite.query(`INSERT INTO archive_bundles(project_id,session_id,token_id,event_id,envelope_hash,
        archive_key,receipt_key,digest,size,version,entry_count)
        VALUES(?,?,?,?,?,?,?,?,1,1,2)`).run('proj_1',captured.sessionId,token.tokenId,captured.eventId,
          hash.envelope_hash,body,receipt,body);
      for (const key of [body, receipt]) expect(await reader.allows({ kind: 'blob', id: key }, 'read')).toBe(false);
      expect(await reader.event(captured.eventId as string)).toBe(JSON.stringify({ summary: 'private source' }));
    } finally { e.sqlite.close(); }
  });

  it('admits only the historical member for raw event payloads, independently of token expiry and run or grant identity', async () => {
    const e = sqliteEnv();
    try {
      const token = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
      const payload = { trigger: 'auto', summary: 'original raw event payload' };
      const captured = envelope({ kind: 'compaction.pre', payload });
      expect(await (await worker.fetch(memberPost(token.token, captured), e.env)).json()).toMatchObject({ persisted: true });
      e.sqlite.query(`UPDATE member_credentials SET expires_at = 0, revoked_at = 1 WHERE id = ?`).run(token.tokenId);
      const resourceId = captured.eventId as string;
      const read = (memberId: string, projectId = 'proj_1') => new RawResourceReader(e.serverEnv, { projectId }, { kind: 'member', memberId }).event(resourceId);
      expect(await read('mem_machine_2')).toBe(JSON.stringify(payload));
      for (const memberId of ['mem_machine_1', 'mem_machine_3', 'mem_machine_4']) expect(await read(memberId)).toBeNull();
      expect(await read('mem_machine_2', 'proj_2')).toBeNull();
      for (const kind of ['run', 'grant'] as const) {
        expect(await new RawResourceReader(e.serverEnv, { projectId: 'proj_1' }, { kind, id: 'mem_machine_2' }).event(resourceId)).toBeNull();
      }
      e.sqlite.query(`UPDATE members SET revoked_at = 1 WHERE id = 'mem_machine_2'`).run();
      expect(await read('mem_machine_2')).toBeNull();
    } finally { e.sqlite.close(); }
  });

  it('holds the raw and processed HTTP contract for uploader, other member, admin and owner', async () => {
    const e = sqliteEnv();
    Object.assign(e.env, { SECRET_WRAP_KEY: { get: async () => btoa('a'.repeat(32)) } });
    const cookie = await ownerCookie(e.db);
    const target: ParityTarget = {
      name: 'cloudflare', url: 'https://s', projectId: 'proj_1', deploymentId: await deploymentIdentity(e.db),
      bindings: { database: 'sqliteEnv fixture', blob: 'fixture bucket', secret: 'OWNER_ENV', vector: null }, memberToken: 'unused',
      ownerHeaders: () => ({ cookie, 'cf-connecting-ip': '1.2.3.4' }),
      memberHeaders: (extra) => memberHeaders('unused', extra), grantHeaders: () => ({}),
      sql: async (sql) => e.sqlite.query(sql).all() as Record<string, unknown>[],
      clockWake: async () => {}, stop: async () => {},
    };
    try {
      await assertRawPrivacy(target, async (request) => {
        const before = e.bucket.gets.length;
        const response = await worker.fetch(request, { ...e.env, ...OWNER_ENV });
        if (request.method === 'GET' && new URL(request.url).pathname.includes('/blobs/') && response.status !== 200) {
          expect(e.bucket.gets.length).toBe(before);
        }
        return response;
      }, SESSION_SECRET);

      const { projectId } = e.sqlite.query(`SELECT project_id AS projectId FROM projects WHERE name = 'raw privacy'`).get() as { projectId: string };
      const rawEvent = e.sqlite.query(`SELECT event_id, payload FROM events WHERE project_id = '${projectId}' AND kind = 'transcript.segment'`).get() as { event_id: string; payload: string };
      const ownReader = new RawResourceReader(e.serverEnv, { projectId }, { kind: 'member', memberId: 'mem_raw_other' });
      const ownerReader = new RawResourceReader(e.serverEnv, { projectId }, { kind: 'member', memberId: 'mem_machine_1' });
      expect(await ownReader.event(rawEvent.event_id)).toBeNull();
      expect(await ownerReader.event(rawEvent.event_id)).toBeNull();

      const uploads = e.sqlite.query(`SELECT key FROM blobs WHERE project_id = '${projectId}' AND token_id = 'mt_raw_uploader'`).all() as { key: string }[];
      const bytesBefore = uploads.map(({ key }) => ({ key, bytes: e.bucket.objects.get(registeredObject(e.sqlite, projectId, key)!)!.bytes.slice() }));
      await publishFixtureDocuments(e.serverEnv, Date.now());
      const transcript = e.sqlite.query(`SELECT p.published_offset AS parsed_offset,t.size,p.failure AS parse_error FROM transcripts t JOIN transcript_publication p ON p.project_id=t.project_id AND p.transcript_id=t.transcript_id WHERE t.project_id = '${projectId}' AND t.machine_id = 'machine_raw_uploader'`).get() as { parsed_offset: number; size: number; parse_error: string | null };
      expect(transcript).toEqual({ parsed_offset: transcript.size, size: transcript.size, parse_error: null });
      expect((await readFixtureRecords(e.serverEnv,projectId)).filter(row=>row.k==='prompt'&&row.text==='processed prompt').map(row=>({text:row.text}))).toEqual([{ text: 'processed prompt' }]);

      const provenanceBefore = e.sqlite.query<Record<string, unknown>, []>(`SELECT * FROM raw_resources ORDER BY rowid`).all();
      const backup = await createBackup(e.db, e.bucket, { producer: 'privacy regression', now: Date.now() });
      const artifact = await backupArtifact(e.db, e.bucket, backup.id);
      expect(artifact).not.toBeNull();
      const rows = artifact!.text.trim().split('\n').map((line) => JSON.parse(line) as { t?: string; r?: Record<string, unknown> });
      expect(rows.filter((row) => row.t === 'raw_resources').map((row) => row.r)).toEqual(provenanceBefore);
      expect(rows.find((row) => row.t === 'events' && row.r?.event_id === rawEvent.event_id)?.r?.payload).toBe(rawEvent.payload);
      for (const held of bytesBefore) expect(e.bucket.objects.get(registeredObject(e.sqlite, projectId, held.key)!)!.bytes).toEqual(held.bytes);
    } finally { e.sqlite.close(); }
  });
});
